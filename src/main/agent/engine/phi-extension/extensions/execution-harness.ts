import type {
  ExtensionFactory,
  SessionStopEvent,
  SessionStopEventResult,
  ToolCallEvent,
  ToolCallEventResult,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
  ToolResultEvent,
  ToolResultEventResult,
  TurnEndEvent
} from '@oh-my-pi/pi-coding-agent'

import { asLocalAgentSession } from '../lib/common'
import {
  extractRawThinkingExcerpt,
  extractThinkingLoopExcerpt,
  getThinkingLoopInterruption,
  isThinkingLoopInterruptedMessage,
  isThinkingRecoveryClampApplied
} from '../lib/thinking-loop-guard'
import { prepareThinkingLoopWireMessages } from '../lib/thinking-loop-distill'
import {
  CapabilityOrientationGate,
  PollingCircuitBreaker,
  ToolLoopGuard,
  classifyBeforeAgentStartPrompt,
  extractIncompleteTodosFromToolResult,
  inspectPrematureStop,
  inspectToolResultGuidance,
  isBackgroundToolInvocation,
  isPollingOrStatusTool,
  isUserDeniedOrDeferredToolOutcome,
  isUserWaitOrReviewTool,
  isWrapperTroubleshootingBashCall,
  toolPreflightReason,
  unmanagedPackageInstallReason,
  TODO_STALE_TOOL_CALL_THRESHOLD,
  WRAPPER_DRIFT_BASH_THRESHOLD,
  type BeforeAgentStartPromptKind
} from '../lib/execution-harness'
import type { WriteLeaseStore } from '../../../agents/write-leases'
import type { PlanMethodIntent } from '../../../../../shared/planRunTypes'
import { ExecutionEvidenceStore } from '../lib/execution-evidence'
import {
  extractToolResultReceipt,
  findForbiddenIntentViolation,
  unwrapXdevToolArgs
} from '../lib/tool-receipt-extractor'
import {
  buildDirectVerificationSummary,
  type DirectVerificationSummary
} from '../lib/direct-method-intents'
import { verifyMethodConstraintsForCompletion } from '../lib/method-constraints'
import {
  MAX_CONSECUTIVE_HARNESS_CONTINUATIONS,
  MAX_PROMPT_HARNESS_CONTINUATIONS
} from '../lib/execution-harness'

export interface ExecutionHarnessOptions {
  writeLeases?: WriteLeaseStore
  /** Live check for whether the owning session is currently inside plan mode. */
  isPlanModeActive?: (ctx?: unknown) => boolean
  /** Live check for whether the owning session has pending async jobs/deliveries. */
  hasPendingAsyncWork?: (ctx?: unknown) => boolean
  /** Live reader for canonical session todo phases (falls back to tool_result mirror when undefined). */
  getTodoPhases?: (ctx?: unknown) => unknown
  /** Live reader for an active/paused plan run summary so the main agent knows how to continue. */
  getActivePlanSummary?: (ctx?: unknown) => string | undefined
  /** Active method constraints for Direct/Auto completion verification (§3.4). */
  getMethodIntents?: (ctx?: unknown) => readonly PlanMethodIntent[] | undefined
  /** Optional extractor for Direct/Auto user prompts keyed by sessionRunId (§3.1). */
  extractDirectIntents?: (
    prompt: string,
    sessionRunId: string
  ) =>
    | readonly PlanMethodIntent[]
    | { readonly intents: readonly PlanMethodIntent[]; readonly conflicts?: readonly string[] }
    | undefined
  /** Optional callback invoked on Direct/Auto completion with the verification summary (§3.4). */
  onVerificationSummary?: (summary: DirectVerificationSummary) => void
  /** Optional callback notified whenever the active Direct/Auto sessionRunId or extracted intents change. */
  onDirectContextChanged?: (context: {
    sessionRunId: string
    intents: readonly PlanMethodIntent[]
  }) => void
  /** Whether local Wrapper pipelines are supported on this host (false on Windows Native). */
  wrapperSupported?: boolean
  /** Optional resolver mapping a declared script tool name to its owning skill ID. */
  resolveScriptToolSkill?: (toolName: string) => string | undefined
  /** Optional step identifier when the harness is attached to a plan step execution. */
  getStepId?: (ctx?: unknown) => string | undefined
  /** Optional plan run identifier when the harness shares a PlanRunService EvidenceStore. */
  getPlanRunId?: (ctx?: unknown) => string | undefined
  /** Shared execution evidence store; when omitted, an internal per-run store is used. */
  evidenceStore?: ExecutionEvidenceStore
  /** Live active-tool provider for in-process sessions where `pi.getActiveTools()` is not bound. */
  getActiveTools?: () => ReadonlySet<string> | readonly string[]
  /** Override whether 2nd pure-thinking recovery may apply one-shot thinking clamp/downgrade. */
  allowRecoveryDowngrade?: boolean
}

const ACTIVE_TODO_STATE_TAG = '<phi_active_todo_state>'
const ACTIVE_PLAN_STATE_TAG = '<phi_active_plan_state>'
const MAX_PROMPT_TODO_ITEMS = 10

function formatActiveTodoStateBlock(
  phases: unknown,
  promptKind: BeforeAgentStartPromptKind = 'user_prompt'
): string | undefined {
  if (!Array.isArray(phases) || phases.length === 0) return undefined
  const lines: string[] = []
  let totalOpen = 0
  let totalCompleted = 0
  for (const phase of phases) {
    if (!phase || typeof phase !== 'object') continue
    const record = phase as { name?: unknown; tasks?: unknown }
    const phaseName =
      typeof record.name === 'string' && record.name.trim() ? record.name.trim() : ''
    const tasks = Array.isArray(record.tasks) ? record.tasks : []
    for (const task of tasks) {
      if (!task || typeof task !== 'object') continue
      const item = task as { content?: unknown; status?: unknown }
      const status = typeof item.status === 'string' ? item.status.trim() : ''
      const content = typeof item.content === 'string' ? item.content.trim() : ''
      if (!content) continue
      if (status === 'completed' || status === 'abandoned') {
        totalCompleted += 1
        continue
      }
      if (status === 'in_progress' || status === 'pending') {
        totalOpen += 1
        if (lines.length < MAX_PROMPT_TODO_ITEMS) {
          lines.push(`- [${status}]${phaseName ? ` (${phaseName})` : ''} ${content}`)
        }
      }
    }
  }
  if (totalOpen === 0) return undefined
  const overflow =
    totalOpen > lines.length ? [`- ... and ${totalOpen - lines.length} more open item(s)`] : []
  const guidanceLine =
    promptKind === 'background_or_system_wakeup'
      ? 'A background task or system continuation just resumed this work. Reconcile the checklist with `todo` (mark finished items `done` and `start` the current item) alongside your next tool call so progress stays accurate.'
      : 'If the user is continuing or resuming this task, proceed from the open items above and keep the `todo` tool updated (`start` / `done` / `drop`) as progress is made. If the user is asking an unrelated quick question, answer directly without modifying `todo`.'
  return [
    ACTIVE_TODO_STATE_TAG,
    `This session has an active todo checklist (${totalCompleted} done, ${totalOpen} open):`,
    ...lines,
    ...overflow,
    guidanceLine,
    '</phi_active_todo_state>'
  ].join('\n')
}

function isContinuityStateBlock(part: string): boolean {
  return part.includes(ACTIVE_TODO_STATE_TAG) || part.includes(ACTIVE_PLAN_STATE_TAG)
}

function extractMessageText(message: unknown): {
  text: string
  stopReason?: string
  hasToolCalls: boolean
  hasNonTextOutput: boolean
  thinkingLoopInterrupted: boolean
  thinkingLoopHitMaxTokens: boolean
  recoveryClampApplied: boolean
  thinkingLoopExcerpt?: string
  thinkingLoopPreLoopPrefix?: string
} {
  if (!message || typeof message !== 'object') {
    return {
      text: '',
      hasToolCalls: false,
      hasNonTextOutput: false,
      thinkingLoopInterrupted: false,
      thinkingLoopHitMaxTokens: false,
      recoveryClampApplied: false
    }
  }
  const record = message as { role?: unknown; stopReason?: unknown; content?: unknown }
  if (record.role !== 'assistant') {
    return {
      text: '',
      hasToolCalls: false,
      hasNonTextOutput: false,
      thinkingLoopInterrupted: false,
      thinkingLoopHitMaxTokens: false,
      recoveryClampApplied: false
    }
  }
  const parts = Array.isArray(record.content) ? record.content : []
  const texts: string[] = []
  let hasToolCalls = false
  let hasNonTextOutput = false
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue
    const block = part as { type?: unknown; text?: unknown }
    if (block.type === 'toolCall') hasToolCalls = true
    if (block.type === 'image') hasNonTextOutput = true
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
  }
  const stopReason = typeof record.stopReason === 'string' ? record.stopReason : undefined
  const text = texts.join('\n')
  const thinkingLoopInterrupted = isThinkingLoopInterruptedMessage(message)
  const recoveryClampApplied = isThinkingRecoveryClampApplied(message)
  const isPureThinkingLength =
    (stopReason === 'length' || stopReason === 'max_tokens') &&
    !hasToolCalls &&
    !hasNonTextOutput &&
    text.trim().length === 0
  const thinkingLoopExcerpt = thinkingLoopInterrupted
    ? extractThinkingLoopExcerpt(message)
    : isPureThinkingLength
      ? extractRawThinkingExcerpt(message)
      : undefined
  const interruptionMeta = getThinkingLoopInterruption(message)
  const interruptionReason = interruptionMeta?.detection.reason
  const thinkingLoopPreLoopPrefix = interruptionMeta?.preLoopPrefix
  const thinkingLoopHitMaxTokens =
    isPureThinkingLength ||
    interruptionReason === 'pure_thinking_max_tokens' ||
    Boolean(thinkingLoopExcerpt?.includes('(output token limit reached during reasoning)'))
  return {
    text,
    stopReason,
    hasToolCalls,
    hasNonTextOutput,
    thinkingLoopInterrupted,
    thinkingLoopHitMaxTokens,
    recoveryClampApplied,
    ...(thinkingLoopExcerpt ? { thinkingLoopExcerpt } : {}),
    ...(thinkingLoopPreLoopPrefix ? { thinkingLoopPreLoopPrefix } : {})
  }
}

function extractResultText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((item) =>
      item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string'
        ? String((item as { text: string }).text)
        : ''
    )
    .join('\n')
}

function isMainAgentContext(ctx: unknown): boolean {
  if (!ctx || typeof ctx !== 'object') return true
  const agent = (ctx as { agent?: { kind?: unknown } }).agent
  return agent?.kind === undefined || agent.kind === 'main'
}

class HarnessTracker {
  private toolCallsInRun = 0
  private toolCallsInTurn = 0
  private turnSeq = 0
  private readonly pendingWaitToolCallIds = new Set<string>()
  private confirmedWaitToolInCurrentTurn = false
  private lastToolTurnHadWaitTool = false
  private backgroundStartedInCurrentTurn = false
  private lastToolTurnStartedBackground = false
  private todoTouchedInRun = false
  private incompleteTodos: string[] = []
  private lastPromptKind: BeforeAgentStartPromptKind = 'user_prompt'
  private nonTodoToolCallsSinceTodoUpdate = 0
  private todoSyncNoticeSent = false
  private wrapperDriftBashCalls = 0
  private wrapperDriftNoticeSent = false
  private consecutiveContinuations = 0
  private consecutiveThinkingFailures = 0
  private totalContinuations = 0
  private thinkingContinuationsInRun = 0
  private readonly loopGuard = new ToolLoopGuard()
  private readonly pollingBreaker = new PollingCircuitBreaker()
  private readonly capabilityOrientationGate = new CapabilityOrientationGate()
  private readonly writeLeases?: WriteLeaseStore
  private readonly isPlanModeActive?: (ctx?: unknown) => boolean
  private readonly hasPendingAsyncWork?: (ctx?: unknown) => boolean
  private readonly getTodoPhases?: (ctx?: unknown) => unknown
  private readonly getActivePlanSummary?: (ctx?: unknown) => string | undefined
  private readonly getMethodIntents?: (ctx?: unknown) => readonly PlanMethodIntent[] | undefined
  private readonly extractDirectIntents?: (
    prompt: string,
    sessionRunId: string
  ) =>
    | readonly PlanMethodIntent[]
    | { readonly intents: readonly PlanMethodIntent[]; readonly conflicts?: readonly string[] }
    | undefined
  private readonly onVerificationSummary?: (summary: DirectVerificationSummary) => void
  private readonly onDirectContextChanged?: (context: {
    sessionRunId: string
    intents: readonly PlanMethodIntent[]
  }) => void
  private readonly resolveScriptToolSkill?: (toolName: string) => string | undefined
  private readonly wrapperSupported?: boolean
  private readonly getStepId?: (ctx?: unknown) => string | undefined
  private readonly getPlanRunId?: (ctx?: unknown) => string | undefined
  private readonly sharedEvidenceStore?: ExecutionEvidenceStore
  private readonly allowRecoveryDowngrade?: boolean
  private evidenceStore: ExecutionEvidenceStore
  private runSequence = 0
  private currentSessionRunId = 'direct_0'
  private extractedDirectIntents: readonly PlanMethodIntent[] = []
  private extractedDirectConflicts: readonly string[] = []

  constructor(options: ExecutionHarnessOptions = {}) {
    this.writeLeases = options.writeLeases
    this.isPlanModeActive = options.isPlanModeActive
    this.hasPendingAsyncWork = options.hasPendingAsyncWork
    this.getTodoPhases = options.getTodoPhases
    this.getActivePlanSummary = options.getActivePlanSummary
    this.getMethodIntents = options.getMethodIntents
    this.extractDirectIntents = options.extractDirectIntents
    this.onVerificationSummary = options.onVerificationSummary
    this.onDirectContextChanged = options.onDirectContextChanged
    this.resolveScriptToolSkill = options.resolveScriptToolSkill
    this.wrapperSupported = options.wrapperSupported
    this.getStepId = options.getStepId
    this.getPlanRunId = options.getPlanRunId
    this.sharedEvidenceStore = options.evidenceStore
    this.allowRecoveryDowngrade = options.allowRecoveryDowngrade
    this.evidenceStore = options.evidenceStore ?? new ExecutionEvidenceStore()
  }

  resetRun(): void {
    this.toolCallsInRun = 0
    this.toolCallsInTurn = 0
    this.pendingWaitToolCallIds.clear()
    this.confirmedWaitToolInCurrentTurn = false
    this.lastToolTurnHadWaitTool = false
    this.backgroundStartedInCurrentTurn = false
    this.lastToolTurnStartedBackground = false
    this.todoTouchedInRun = false
    this.incompleteTodos = []
    this.nonTodoToolCallsSinceTodoUpdate = 0
    this.todoSyncNoticeSent = false
    this.wrapperDriftBashCalls = 0
    this.wrapperDriftNoticeSent = false
    this.consecutiveContinuations = 0
    this.consecutiveThinkingFailures = 0
    this.totalContinuations = 0
    this.thinkingContinuationsInRun = 0
    this.loopGuard.reset()
    this.pollingBreaker.reset()
    // CapabilityOrientationGate is session-scoped so retries, "continue", and follow-up
    // debugging turns never re-nudge already-dismissed capabilities.
    if (!this.sharedEvidenceStore) {
      this.evidenceStore = new ExecutionEvidenceStore()
    }
  }

  private refreshDirectIntentsForPrompt(prompt: unknown): void {
    if (typeof prompt !== 'string' || !this.extractDirectIntents) {
      this.extractedDirectIntents = []
      this.extractedDirectConflicts = []
      return
    }
    try {
      const extracted = this.extractDirectIntents(prompt, this.currentSessionRunId)
      if (Array.isArray(extracted)) {
        this.extractedDirectIntents = extracted
        this.extractedDirectConflicts = []
      } else if (extracted && typeof extracted === 'object') {
        const structured = extracted as {
          readonly intents: readonly PlanMethodIntent[]
          readonly conflicts?: readonly string[]
        }
        this.extractedDirectIntents = structured.intents ?? []
        this.extractedDirectConflicts = structured.conflicts ?? []
      } else {
        this.extractedDirectIntents = []
        this.extractedDirectConflicts = []
      }
    } catch {
      this.extractedDirectIntents = []
      this.extractedDirectConflicts = []
    }
  }

  onBeforeAgentStart(prompt: unknown): { systemPrompt?: string } | undefined {
    const kind = classifyBeforeAgentStartPrompt(prompt)
    this.lastPromptKind = kind
    if (kind === 'user_prompt') {
      this.resetRun()
      this.runSequence += 1
      this.currentSessionRunId = `direct_${this.runSequence}`
      this.refreshDirectIntentsForPrompt(prompt)
      this.onDirectContextChanged?.({
        sessionRunId: this.currentSessionRunId,
        intents: this.extractedDirectIntents
      })
      return undefined
    }
    if (kind === 'background_or_system_wakeup') {
      this.consecutiveContinuations = 0
      this.consecutiveThinkingFailures = 0
      this.lastToolTurnHadWaitTool = false
      this.lastToolTurnStartedBackground = false
      this.nonTodoToolCallsSinceTodoUpdate = 0
      this.todoSyncNoticeSent = false
    }
    this.startTurn()
    return undefined
  }

  buildContinuitySystemPrompt(
    rawSystemPrompt: unknown,
    ctx?: unknown
  ): { systemPrompt: string[] } | undefined {
    if (!Array.isArray(rawSystemPrompt)) return undefined
    const existing = rawSystemPrompt.filter((part): part is string => typeof part === 'string')
    const stripped = existing.filter((part) => !isContinuityStateBlock(part))
    const hadStale = stripped.length !== existing.length

    let activeBlock: string | undefined
    if (this.isPlanModeActive?.(ctx) !== true) {
      const planSummary = this.getActivePlanSummary?.(ctx)?.trim()
      if (planSummary) {
        activeBlock = `${ACTIVE_PLAN_STATE_TAG}\n${planSummary}\n</phi_active_plan_state>`
      } else if (this.getTodoPhases) {
        activeBlock = formatActiveTodoStateBlock(this.getTodoPhases(ctx), this.lastPromptKind)
      }
    }

    if (!activeBlock) {
      return hadStale ? { systemPrompt: stripped } : undefined
    }
    return { systemPrompt: [...stripped, activeBlock] }
  }

  private resolveActiveMethodIntents(ctx?: unknown): readonly PlanMethodIntent[] {
    const external = this.getMethodIntents?.(ctx) ?? []
    if (this.extractedDirectIntents.length === 0) return external
    if (external.length === 0) return this.extractedDirectIntents
    const seen = new Set(external.map((i) => i.id))
    return [...external, ...this.extractedDirectIntents.filter((i) => !seen.has(i.id))]
  }

  private hasActiveBackgroundRuns(ctx?: unknown): boolean {
    if (this.writeLeases || this.hasPendingAsyncWork) {
      return (
        (this.writeLeases !== undefined && this.writeLeases.list().length > 0) ||
        this.hasPendingAsyncWork?.(ctx) === true
      )
    }
    return this.toolCallsInTurn > 0
      ? this.backgroundStartedInCurrentTurn
      : this.lastToolTurnStartedBackground
  }

  private resolveIncompleteTodos(ctx?: unknown): readonly string[] {
    if (!this.todoTouchedInRun && this.lastPromptKind !== 'background_or_system_wakeup') return []
    if (this.getTodoPhases) {
      const canonical = extractIncompleteTodosFromToolResult({
        phases: this.getTodoPhases(ctx)
      })
      if (canonical !== undefined) return canonical
    }
    return this.incompleteTodos
  }

  private hasWaitToolInCurrentTurn(): boolean {
    return (
      this.confirmedWaitToolInCurrentTurn ||
      this.pendingWaitToolCallIds.size > 0 ||
      this.backgroundStartedInCurrentTurn
    )
  }

  private isAwaitingUserOrBackground(): boolean {
    return this.toolCallsInTurn > 0 ? this.hasWaitToolInCurrentTurn() : this.lastToolTurnHadWaitTool
  }

  private inspectOutcomeForUserDenial(outcome: {
    isError: boolean
    content?: unknown
    details?: unknown
  }): void {
    const resultText = extractResultText(outcome.content)
    if (
      isUserDeniedOrDeferredToolOutcome({
        isError: outcome.isError,
        resultText,
        details: outcome.details
      })
    ) {
      this.toolCallsInRun = Math.max(1, this.toolCallsInRun)
      this.toolCallsInTurn = Math.max(1, this.toolCallsInTurn)
      this.confirmedWaitToolInCurrentTurn = true
    }
  }

  private settleWaitToolOutcome(
    toolCallId: unknown,
    effectiveToolName: string,
    isError: boolean
  ): void {
    if (!isUserWaitOrReviewTool(effectiveToolName)) return
    const key =
      typeof toolCallId === 'string' && toolCallId.length > 0 ? toolCallId : '__anon_wait__'
    this.pendingWaitToolCallIds.delete(key)
    if (!isError) {
      this.confirmedWaitToolInCurrentTurn = true
    }
  }

  startTurn(): void {
    this.turnSeq += 1
    this.toolCallsInTurn = 0
    this.pendingWaitToolCallIds.clear()
    this.confirmedWaitToolInCurrentTurn = false
    this.backgroundStartedInCurrentTurn = false
  }

  endTurn(event?: TurnEndEvent): void {
    const toolResults = (event as { toolResults?: unknown } | undefined)?.toolResults
    if (Array.isArray(toolResults)) {
      for (const item of toolResults) {
        if (!item || typeof item !== 'object') continue
        const record = item as { isError?: unknown; content?: unknown; details?: unknown }
        this.inspectOutcomeForUserDenial({
          isError: record.isError === true,
          content: record.content,
          details: record.details
        })
      }
    }
    if (this.toolCallsInTurn > 0) {
      this.consecutiveContinuations = 0
      this.consecutiveThinkingFailures = 0
      this.lastToolTurnHadWaitTool = this.hasWaitToolInCurrentTurn()
      this.lastToolTurnStartedBackground = this.backgroundStartedInCurrentTurn
    }
  }

  onToolCall(
    event: ToolCallEvent,
    activeTools: ReadonlySet<string>,
    ctx?: unknown
  ): ToolCallEventResult | undefined {
    const installReason = unmanagedPackageInstallReason(event.toolName, event.input, activeTools)
    if (installReason) {
      this.loopGuard.markCallBlocked(event.toolCallId)
      return { block: true, reason: installReason }
    }
    const preflightReason = toolPreflightReason(event.toolName, event.input)
    if (preflightReason) {
      this.loopGuard.markCallBlocked(event.toolCallId)
      return { block: true, reason: preflightReason }
    }
    const overlapReason = this.writeLeases?.findMainOverlapConflict({
      toolName: event.toolName,
      args: event.input
    })?.reason
    if (overlapReason) {
      this.loopGuard.markCallBlocked(event.toolCallId)
      return { block: true, reason: overlapReason }
    }
    const { effectiveToolName, effectiveArgs } = unwrapXdevToolArgs(event.toolName, event.input)
    // §3.1: Enforce forbidden method constraints before executing the tool (including direct shell/eval commands).
    const activeIntents = this.resolveActiveMethodIntents(ctx)
    const forbidden = findForbiddenIntentViolation({
      effectiveToolName,
      effectiveArgs,
      intents: activeIntents,
      resolveScriptToolSkill: this.resolveScriptToolSkill
    })
    if (forbidden) {
      this.loopGuard.markCallBlocked(event.toolCallId)
      return {
        block: true,
        reason: `Tool invocation blocked by forbidden method constraint "${forbidden.id}" (§3.1).`
      }
    }
    const pollBlock = this.pollingBreaker.beforeToolCall({
      toolName: effectiveToolName,
      args: effectiveArgs,
      hasActiveBackgroundRuns: this.hasActiveBackgroundRuns(ctx)
    })
    if (pollBlock) {
      this.loopGuard.markCallBlocked(event.toolCallId)
      return pollBlock
    }
    const loopReason = this.loopGuard.checkBeforeToolCall({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: event.input,
      activeTools
    })
    if (loopReason) {
      return { block: true, reason: loopReason }
    }
    if (this.runSequence > 0) {
      const orientationBlock = this.capabilityOrientationGate.beforeToolCall({
        toolCallId: event.toolCallId,
        toolName: effectiveToolName,
        args: effectiveArgs,
        activeTools,
        planModeActive: this.isPlanModeActive?.(ctx) === true,
        isOfficialScriptTool: Boolean(this.resolveScriptToolSkill?.(effectiveToolName)),
        turnKey: `${this.runSequence}:${this.turnSeq}`,
        wrapperSupported: this.wrapperSupported
      })
      if (orientationBlock) {
        this.loopGuard.markCallBlocked(event.toolCallId)
        return orientationBlock
      }
    }
    return undefined
  }

  onToolStart(event: ToolExecutionStartEvent): void {
    this.toolCallsInRun += 1
    this.toolCallsInTurn += 1
    const { effectiveToolName, effectiveArgs } = unwrapXdevToolArgs(event.toolName, event.args)
    if (effectiveToolName === 'todo') {
      this.todoTouchedInRun = true
    }
    if (isUserWaitOrReviewTool(effectiveToolName)) {
      const key =
        typeof event.toolCallId === 'string' && event.toolCallId.length > 0
          ? event.toolCallId
          : '__anon_wait__'
      this.pendingWaitToolCallIds.add(key)
    } else if (isBackgroundToolInvocation(effectiveToolName, effectiveArgs)) {
      this.confirmedWaitToolInCurrentTurn = true
      this.backgroundStartedInCurrentTurn = true
    }
  }

  onToolEnd(event: ToolExecutionEndEvent): void {
    const { effectiveToolName } = unwrapXdevToolArgs(event.toolName, undefined)
    this.settleWaitToolOutcome(event.toolCallId, effectiveToolName, event.isError === true)
    const rawResult = (event as { result?: unknown }).result
    const record =
      rawResult && typeof rawResult === 'object'
        ? (rawResult as { content?: unknown; details?: unknown })
        : undefined
    if (effectiveToolName === 'todo' && event.isError !== true) {
      this.todoTouchedInRun = true
      const incomplete = extractIncompleteTodosFromToolResult(record?.details)
      if (incomplete !== undefined) {
        this.incompleteTodos = incomplete
      }
    }
    this.inspectOutcomeForUserDenial({
      isError: event.isError === true,
      content:
        record?.content ??
        (typeof rawResult === 'string' ? [{ type: 'text', text: rawResult }] : undefined),
      details: record?.details
    })
  }

  private recordToolResultReceipt(
    event: ToolResultEvent,
    effectiveToolName: string,
    effectiveArgs: unknown,
    resultText: string,
    details: unknown,
    ctx?: unknown
  ): void {
    const receipt = extractToolResultReceipt({
      rawToolName: event.toolName,
      rawArgs: event.input,
      effectiveToolName,
      effectiveArgs,
      toolCallId: event.toolCallId,
      fallbackSeq: this.toolCallsInRun,
      resultText,
      details,
      isError: event.isError,
      planRunId: this.getPlanRunId?.(ctx),
      stepId: this.getStepId?.(ctx),
      ...(this.resolveScriptToolSkill
        ? { resolveScriptToolSkill: this.resolveScriptToolSkill }
        : {}),
      findByWrapperRunId: (runId) =>
        this.evidenceStore.listExecutions().find((rec) => rec.wrapperRunId === runId)
    })
    if (receipt) {
      this.evidenceStore.ingestReceipt(
        receipt.planRunId || receipt.sessionRunId
          ? receipt
          : { ...receipt, sessionRunId: this.currentSessionRunId }
      )
    }
  }

  private evaluateWrapperDriftNotice(
    effectiveToolName: string,
    effectiveArgs: unknown,
    isBackground: boolean,
    activeTools: ReadonlySet<string>
  ): string | undefined {
    if (effectiveToolName === 'Wrapper') {
      this.wrapperDriftBashCalls = 0
      this.wrapperDriftNoticeSent = false
      return undefined
    }
    if (this.wrapperSupported === false || !activeTools.has('Wrapper')) return undefined
    if (isWrapperTroubleshootingBashCall(effectiveToolName, effectiveArgs)) {
      this.wrapperDriftBashCalls += 1
      if (
        this.wrapperDriftBashCalls >= WRAPPER_DRIFT_BASH_THRESHOLD &&
        !this.wrapperDriftNoticeSent
      ) {
        this.wrapperDriftNoticeSent = true
        return (
          'Repeated foreground `bash` / container troubleshooting detected while `Wrapper` is available. ' +
          'Delegate wrapper contract verification, container probing, execution, and troubleshooting back to `Wrapper` (with `background: true`), ' +
          'or pass `async: true` if a long-running shell command must run directly so Phi tracks it in Background Jobs.'
        )
      }
      return undefined
    }
    if ((effectiveToolName === 'bash' || effectiveToolName === 'powershell') && isBackground) {
      this.wrapperDriftBashCalls = 0
    }
    return undefined
  }

  private evaluateTodoSyncNotice(
    effectiveToolName: string,
    activeTools: ReadonlySet<string>,
    ctx?: unknown
  ): string | undefined {
    if (
      effectiveToolName === 'todo' ||
      !activeTools.has('todo') ||
      this.isPlanModeActive?.(ctx) === true ||
      isPollingOrStatusTool(effectiveToolName) ||
      isUserWaitOrReviewTool(effectiveToolName)
    ) {
      return undefined
    }
    const openTodos = this.resolveIncompleteTodos(ctx)
    if (openTodos.length === 0) return undefined
    this.nonTodoToolCallsSinceTodoUpdate += 1
    if (
      this.nonTodoToolCallsSinceTodoUpdate < TODO_STALE_TOOL_CALL_THRESHOLD ||
      this.todoSyncNoticeSent
    ) {
      return undefined
    }
    this.todoSyncNoticeSent = true
    return (
      `Active \`todo\` checklist has ${openTodos.length} open item(s) and has not been updated in ` +
      `${this.nonTodoToolCallsSinceTodoUpdate} tool calls. Batch a \`todo\` update (\`done\` / \`start\`) ` +
      'alongside your next real tool call so displayed progress stays aligned with actual work.'
    )
  }

  onToolResult(
    event: ToolResultEvent,
    activeTools: ReadonlySet<string>,
    ctx?: unknown
  ): ToolResultEventResult | undefined {
    this.toolCallsInRun = Math.max(1, this.toolCallsInRun)
    this.toolCallsInTurn = Math.max(1, this.toolCallsInTurn)
    const resultText = extractResultText(event.content)
    const { effectiveToolName, effectiveArgs } = unwrapXdevToolArgs(event.toolName, event.input)
    this.capabilityOrientationGate.observeToolResult(
      effectiveToolName,
      effectiveArgs,
      Boolean(this.resolveScriptToolSkill?.(effectiveToolName))
    )
    this.settleWaitToolOutcome(event.toolCallId, effectiveToolName, event.isError)
    const details = (event as { details?: unknown }).details
    const isBackground = isBackgroundToolInvocation(
      effectiveToolName,
      effectiveArgs,
      resultText,
      details
    )
    if (isBackground) {
      this.confirmedWaitToolInCurrentTurn = true
      this.backgroundStartedInCurrentTurn = true
    }
    this.inspectOutcomeForUserDenial({
      isError: event.isError,
      content: event.content,
      details
    })
    if (effectiveToolName === 'todo' && !event.isError) {
      this.todoTouchedInRun = true
      this.nonTodoToolCallsSinceTodoUpdate = 0
      this.todoSyncNoticeSent = false
      const incomplete = extractIncompleteTodosFromToolResult(details)
      if (incomplete !== undefined) {
        this.incompleteTodos = incomplete
      }
    }
    this.recordToolResultReceipt(event, effectiveToolName, effectiveArgs, resultText, details, ctx)
    const loopNotice = this.loopGuard.recordToolResult({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: event.input,
      resultText,
      isError: event.isError,
      activeTools
    })
    const pollingNotice = this.pollingBreaker.afterToolResult({
      toolName: effectiveToolName,
      args: effectiveArgs,
      resultText,
      isError: event.isError,
      hasActiveBackgroundRuns: this.hasActiveBackgroundRuns(ctx)
    })
    const wrapperDriftNotice = this.evaluateWrapperDriftNotice(
      effectiveToolName,
      effectiveArgs,
      isBackground,
      activeTools
    )
    const todoSyncNotice = this.evaluateTodoSyncNotice(effectiveToolName, activeTools, ctx)
    const outcome = inspectToolResultGuidance({
      toolName: event.toolName,
      resultText,
      activeTools,
      loopNotice,
      pollingNotice,
      wrapperDriftNotice,
      todoSyncNotice
    })
    return outcome.guidance ? { additionalContext: outcome.guidance } : undefined
  }

  private evaluateMethodConstraintsOnStop(
    ctx: unknown,
    withinContinuationBudget: boolean
  ): SessionStopEventResult | undefined {
    if (
      withinContinuationBudget &&
      this.extractedDirectConflicts.length > 0 &&
      this.toolCallsInRun === 0
    ) {
      this.consecutiveContinuations += 1
      this.totalContinuations += 1
      const conflictList = this.extractedDirectConflicts.map((c) => `- ${c}`).join('\n')
      this.extractedDirectConflicts = []
      return {
        continue: true,
        additionalContext: `<phi_execution_harness>\nMethod constraint conflict or ambiguity detected (§3.1):\n${conflictList}\nClarify with the user before executing conflicting or ambiguous capabilities.\n</phi_execution_harness>`
      }
    }
    const intents = this.resolveActiveMethodIntents(ctx)
    if (intents.length === 0) return undefined
    const strictDirectScope = this.extractedDirectIntents.length > 0
    const relevantExecutions = this.evidenceStore
      .listExecutions()
      .filter((rec) =>
        strictDirectScope
          ? rec.sessionRunId === this.currentSessionRunId
          : !rec.sessionRunId || rec.sessionRunId === this.currentSessionRunId
      )
    const verdict = verifyMethodConstraintsForCompletion({
      intents,
      executions: relevantExecutions
    })
    if (!verdict.canComplete && withinContinuationBudget) {
      this.consecutiveContinuations += 1
      this.totalContinuations += 1
      return {
        continue: true,
        additionalContext:
          `<phi_execution_harness>\nMethod constraint verification blocked completion:\n` +
          verdict.violations.map((r) => `- ${r}`).join('\n') +
          `\nSatisfy the required method constraints with verified tool execution (or report the exact blocker) before finishing.\n</phi_execution_harness>`
      }
    }
    // Always persist verification summary on final stop (including canComplete: false
    // when continuation budget is exhausted) so failed verifications are never dropped (§3.1).
    if (this.onVerificationSummary) {
      try {
        this.onVerificationSummary(
          buildDirectVerificationSummary({
            sessionRunId: this.currentSessionRunId,
            intents,
            executions: relevantExecutions
          })
        )
      } catch {
        // Fault-isolated persistence
      }
    }
    return undefined
  }

  onSessionStop(event: SessionStopEvent, ctx?: unknown): SessionStopEventResult | undefined {
    const extracted = extractMessageText(event.last_assistant_message)
    const incompleteTodos = this.resolveIncompleteTodos(ctx)
    const decision = inspectPrematureStop({
      text: extracted.text,
      stopReason: extracted.stopReason,
      hasToolCalls: extracted.hasToolCalls,
      hasNonTextOutput: extracted.hasNonTextOutput,
      thinkingLoopInterrupted: extracted.thinkingLoopInterrupted,
      thinkingLoopHitMaxTokens: extracted.thinkingLoopHitMaxTokens,
      recoveryClampApplied: extracted.recoveryClampApplied,
      ...(extracted.thinkingLoopExcerpt
        ? { thinkingLoopExcerpt: extracted.thinkingLoopExcerpt }
        : {}),
      ...(extracted.thinkingLoopPreLoopPrefix
        ? { thinkingLoopPreLoopPrefix: extracted.thinkingLoopPreLoopPrefix }
        : {}),
      ...(this.allowRecoveryDowngrade !== undefined
        ? { allowRecoveryDowngrade: this.allowRecoveryDowngrade }
        : {}),
      toolCallsInRun: this.toolCallsInRun,
      awaitingUserOrBackground: this.isAwaitingUserOrBackground(),
      backgroundJobStarted: this.hasActiveBackgroundRuns(ctx),
      planModeActive: this.isPlanModeActive?.(ctx) === true,
      incompleteTodoCount: incompleteTodos.length,
      incompleteTodoSamples: incompleteTodos.slice(0, 5),
      consecutiveContinuations: this.consecutiveContinuations,
      consecutiveThinkingFailures: this.consecutiveThinkingFailures,
      totalContinuations: this.totalContinuations,
      thinkingContinuationsInRun: this.thinkingContinuationsInRun,
      signalAborted: Boolean(event.signal?.aborted)
    })
    if (!decision.continue) {
      this.consecutiveThinkingFailures = 0
      const stopReasonAllowsGuard =
        extracted.stopReason === undefined || extracted.stopReason === 'stop'
      const canRunConstraintGuard =
        !event.signal?.aborted &&
        stopReasonAllowsGuard &&
        !extracted.hasToolCalls &&
        !extracted.thinkingLoopInterrupted &&
        !this.isAwaitingUserOrBackground() &&
        !this.hasActiveBackgroundRuns(ctx) &&
        this.isPlanModeActive?.(ctx) !== true
      if (!canRunConstraintGuard) return undefined
      const withinContinuationBudget =
        this.consecutiveContinuations < MAX_CONSECUTIVE_HARNESS_CONTINUATIONS &&
        this.totalContinuations < MAX_PROMPT_HARNESS_CONTINUATIONS
      return this.evaluateMethodConstraintsOnStop(ctx, withinContinuationBudget)
    }
    this.consecutiveContinuations += 1
    if (decision.kind === 'thinking_loop') {
      this.consecutiveThinkingFailures += 1
      this.thinkingContinuationsInRun += 1
    } else {
      this.consecutiveThinkingFailures = 0
      this.totalContinuations += 1
    }
    return { continue: true, additionalContext: decision.additionalContext }
  }
}

export function createExecutionHarnessExtension(
  options: ExecutionHarnessOptions = {}
): ExtensionFactory {
  return (pi) => {
    const tracker = new HarnessTracker(options)
    const activeToolSet = (): ReadonlySet<string> => {
      if (options.getActiveTools) {
        try {
          const tools = options.getActiveTools()
          return tools instanceof Set ? tools : new Set(tools)
        } catch {
          // Fall through to pi.getActiveTools()
        }
      }
      try {
        return new Set(pi.getActiveTools?.() ?? [])
      } catch {
        return new Set()
      }
    }

    const disableBuiltInMainTodoStopReminders = (ctx: unknown): void => {
      if (!isMainAgentContext(ctx)) return
      const agentId =
        ctx && typeof ctx === 'object' ? (ctx as { agent?: { id?: unknown } }).agent?.id : undefined
      if (typeof agentId !== 'string' || !agentId) return
      try {
        const ref = pi.pi?.AgentRegistry?.global?.().get(agentId)
        const liveSession = asLocalAgentSession(ref?.session) as
          { disableStopTimeTodoReminders?: () => void } | undefined
        liveSession?.disableStopTimeTodoReminders?.()
      } catch {
        // Synthetic unit-test ExtensionAPI mocks need not expose AgentRegistry.
      }
    }

    pi.on('session_start', (_event, ctx) => {
      disableBuiltInMainTodoStopReminders(ctx)
    })
    pi.on('session_switch', (_event, ctx) => {
      disableBuiltInMainTodoStopReminders(ctx)
    })
    pi.on('context', (event, ctx) => {
      if (!isMainAgentContext(ctx)) return undefined
      const messages = (event as { messages?: unknown[] } | undefined)?.messages
      if (!Array.isArray(messages)) return undefined
      return prepareThinkingLoopWireMessages(messages) ? { messages: event.messages } : undefined
    })
    pi.on('before_agent_start', (event, ctx) => {
      if (!isMainAgentContext(ctx)) return undefined
      disableBuiltInMainTodoStopReminders(ctx)
      const payload = event as { prompt?: unknown; systemPrompt?: unknown } | undefined
      tracker.onBeforeAgentStart(payload?.prompt)
      return tracker.buildContinuitySystemPrompt(payload?.systemPrompt, ctx)
    })
    pi.on('turn_start', (_event, ctx) => {
      if (isMainAgentContext(ctx)) tracker.startTurn()
    })
    pi.on('turn_end', (event, ctx) => {
      if (isMainAgentContext(ctx)) tracker.endTurn(event)
    })
    pi.on('tool_call', (event, ctx) =>
      isMainAgentContext(ctx) ? tracker.onToolCall(event, activeToolSet(), ctx) : undefined
    )
    pi.on('tool_execution_start', (event, ctx) => {
      if (isMainAgentContext(ctx)) tracker.onToolStart(event)
    })
    pi.on('tool_execution_end', (event, ctx) => {
      if (isMainAgentContext(ctx)) tracker.onToolEnd(event)
    })
    pi.on('tool_result', (event, ctx) =>
      isMainAgentContext(ctx) ? tracker.onToolResult(event, activeToolSet(), ctx) : undefined
    )
    pi.on('session_stop', (event, ctx) =>
      isMainAgentContext(ctx) ? tracker.onSessionStop(event, ctx) : undefined
    )
  }
}
