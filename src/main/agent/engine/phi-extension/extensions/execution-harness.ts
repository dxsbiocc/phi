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

import {
  PollingCircuitBreaker,
  ToolLoopGuard,
  classifyBeforeAgentStartPrompt,
  extractIncompleteTodosFromToolResult,
  inspectPrematureStop,
  inspectToolResultGuidance,
  isBackgroundToolInvocation,
  isUserDeniedOrDeferredToolOutcome,
  isUserWaitOrReviewTool,
  toolPreflightReason,
  unmanagedPackageInstallReason,
  type ActiveWrapperRunInfo,
  type PreRoutedCapabilityHint
} from '../lib/execution-harness'
import type { WriteLeaseStore } from '../../../agents/write-leases'
import type { PlanMethodIntent } from '../../../../../shared/planRunTypes'
import { ExecutionEvidenceStore } from '../lib/execution-evidence'
import {
  extractToolResultReceipt,
  unwrapXdevToolArgs
} from '../lib/tool-receipt-extractor'
import { verifyMethodConstraintsForCompletion } from '../lib/method-constraints'
import {
  MAX_CONSECUTIVE_HARNESS_CONTINUATIONS,
  MAX_PROMPT_HARNESS_CONTINUATIONS
} from '../lib/execution-harness'

export interface ExecutionHarnessOptions {
  now?: () => number
  /** @deprecated Heuristic pre-routing removed; kept optional for caller compatibility. */
  getPreRoutedCapabilities?: () => readonly PreRoutedCapabilityHint[]
  /** @deprecated Heuristic mid-run wrapper gate removed; kept optional for caller compatibility. */
  matchCapabilitiesForTerms?: (terms: readonly string[]) => readonly PreRoutedCapabilityHint[]
  /** @deprecated Heuristic prose overlap removed; kept optional for caller compatibility. */
  getActiveWrapperRuns?: () => readonly ActiveWrapperRunInfo[]
  writeLeases?: WriteLeaseStore
  /** Live check for whether the owning session is currently inside plan mode. */
  isPlanModeActive?: (ctx?: unknown) => boolean
  /** Live check for whether the owning session has pending async jobs/deliveries. */
  hasPendingAsyncWork?: (ctx?: unknown) => boolean
  /** Live reader for canonical session todo phases (falls back to tool_result mirror when undefined). */
  getTodoPhases?: (ctx?: unknown) => unknown
  /** Active method constraints for Direct/Auto completion verification (§3.4). */
  getMethodIntents?: (ctx?: unknown) => readonly PlanMethodIntent[] | undefined
  /** Optional step identifier when the harness is attached to a plan step execution. */
  getStepId?: (ctx?: unknown) => string | undefined
  /** Optional plan run identifier when the harness shares a PlanRunService EvidenceStore. */
  getPlanRunId?: (ctx?: unknown) => string | undefined
  /** Shared execution evidence store; when omitted, an internal per-run store is used. */
  evidenceStore?: ExecutionEvidenceStore
}

function extractMessageText(message: unknown): {
  text: string
  stopReason?: string
  hasToolCalls: boolean
  hasNonTextOutput: boolean
} {
  if (!message || typeof message !== 'object') {
    return { text: '', hasToolCalls: false, hasNonTextOutput: false }
  }
  const record = message as { role?: unknown; stopReason?: unknown; content?: unknown }
  if (record.role !== 'assistant') return { text: '', hasToolCalls: false, hasNonTextOutput: false }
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
  return {
    text: texts.join('\n'),
    stopReason: typeof record.stopReason === 'string' ? record.stopReason : undefined,
    hasToolCalls,
    hasNonTextOutput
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
  private waitToolCalledInCurrentTurn = false
  private lastToolTurnHadWaitTool = false
  private backgroundStartedInCurrentTurn = false
  private lastToolTurnStartedBackground = false
  private todoTouchedInRun = false
  private incompleteTodos: string[] = []
  private consecutiveContinuations = 0
  private totalContinuations = 0
  private readonly loopGuard = new ToolLoopGuard()
  private readonly pollingBreaker = new PollingCircuitBreaker()
  private readonly writeLeases?: WriteLeaseStore
  private readonly isPlanModeActive?: (ctx?: unknown) => boolean
  private readonly hasPendingAsyncWork?: (ctx?: unknown) => boolean
  private readonly getTodoPhases?: (ctx?: unknown) => unknown
  private readonly getMethodIntents?: (ctx?: unknown) => readonly PlanMethodIntent[] | undefined
  private readonly getStepId?: (ctx?: unknown) => string | undefined
  private readonly getPlanRunId?: (ctx?: unknown) => string | undefined
  private readonly sharedEvidenceStore?: ExecutionEvidenceStore
  private evidenceStore: ExecutionEvidenceStore

  constructor(options: ExecutionHarnessOptions = {}) {
    this.writeLeases = options.writeLeases
    this.isPlanModeActive = options.isPlanModeActive
    this.hasPendingAsyncWork = options.hasPendingAsyncWork
    this.getTodoPhases = options.getTodoPhases
    this.getMethodIntents = options.getMethodIntents
    this.getStepId = options.getStepId
    this.getPlanRunId = options.getPlanRunId
    this.sharedEvidenceStore = options.evidenceStore
    this.evidenceStore = options.evidenceStore ?? new ExecutionEvidenceStore()
  }

  resetRun(): void {
    this.toolCallsInRun = 0
    this.toolCallsInTurn = 0
    this.waitToolCalledInCurrentTurn = false
    this.lastToolTurnHadWaitTool = false
    this.backgroundStartedInCurrentTurn = false
    this.lastToolTurnStartedBackground = false
    this.todoTouchedInRun = false
    this.incompleteTodos = []
    this.consecutiveContinuations = 0
    this.totalContinuations = 0
    this.loopGuard.reset()
    this.pollingBreaker.reset()
    if (!this.sharedEvidenceStore) {
      this.evidenceStore = new ExecutionEvidenceStore()
    }
  }

  onBeforeAgentStart(prompt: unknown): void {
    const kind = classifyBeforeAgentStartPrompt(prompt)
    if (kind === 'user_prompt') {
      this.resetRun()
      return
    }
    if (kind === 'background_or_system_wakeup') {
      this.consecutiveContinuations = 0
      this.lastToolTurnHadWaitTool = false
      this.lastToolTurnStartedBackground = false
    }
    this.startTurn()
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
    if (!this.todoTouchedInRun) return []
    if (this.getTodoPhases) {
      const canonical = extractIncompleteTodosFromToolResult({
        phases: this.getTodoPhases(ctx)
      })
      if (canonical !== undefined) return canonical
    }
    return this.incompleteTodos
  }

  private isAwaitingUserOrBackground(): boolean {
    return this.toolCallsInTurn > 0
      ? this.waitToolCalledInCurrentTurn
      : this.lastToolTurnHadWaitTool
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
      this.waitToolCalledInCurrentTurn = true
    }
  }

  startTurn(): void {
    this.toolCallsInTurn = 0
    this.waitToolCalledInCurrentTurn = false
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
      this.lastToolTurnHadWaitTool = this.waitToolCalledInCurrentTurn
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
    return loopReason ? { block: true, reason: loopReason } : undefined
  }

  onToolStart(event: ToolExecutionStartEvent): void {
    this.toolCallsInRun += 1
    this.toolCallsInTurn += 1
    const { effectiveToolName, effectiveArgs } = unwrapXdevToolArgs(event.toolName, event.args)
    if (effectiveToolName === 'todo') {
      this.todoTouchedInRun = true
    }
    if (isUserWaitOrReviewTool(effectiveToolName)) {
      this.waitToolCalledInCurrentTurn = true
    } else if (isBackgroundToolInvocation(effectiveToolName, effectiveArgs)) {
      this.waitToolCalledInCurrentTurn = true
      this.backgroundStartedInCurrentTurn = true
    }
  }

  onToolEnd(event: ToolExecutionEndEvent): void {
    const rawResult = (event as { result?: unknown }).result
    const record =
      rawResult && typeof rawResult === 'object'
        ? (rawResult as { content?: unknown; details?: unknown })
        : undefined
    if (event.toolName === 'todo' && event.isError !== true) {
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

  onToolResult(
    event: ToolResultEvent,
    activeTools: ReadonlySet<string>,
    ctx?: unknown
  ): ToolResultEventResult | undefined {
    this.toolCallsInRun = Math.max(1, this.toolCallsInRun)
    this.toolCallsInTurn = Math.max(1, this.toolCallsInTurn)
    const resultText = extractResultText(event.content)
    const { effectiveToolName, effectiveArgs } = unwrapXdevToolArgs(event.toolName, event.input)
    const details = (event as { details?: unknown }).details
    const isBackground = isBackgroundToolInvocation(effectiveToolName, effectiveArgs, resultText)
    if (isBackground) {
      this.waitToolCalledInCurrentTurn = true
      this.backgroundStartedInCurrentTurn = true
    }
    this.inspectOutcomeForUserDenial({
      isError: event.isError,
      content: event.content,
      details
    })
    if (effectiveToolName === 'todo' && !event.isError) {
      this.todoTouchedInRun = true
      const incomplete = extractIncompleteTodosFromToolResult(details)
      if (incomplete !== undefined) {
        this.incompleteTodos = incomplete
      }
    }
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
      findByWrapperRunId: (runId) =>
        this.evidenceStore.listExecutions().find((rec) => rec.wrapperRunId === runId)
    })
    if (receipt) {
      this.evidenceStore.ingestReceipt(receipt)
    }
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
    const outcome = inspectToolResultGuidance({
      toolName: event.toolName,
      args: event.input,
      resultText,
      isError: event.isError,
      durationMs: 0,
      activeTools,
      discoveredCapabilitiesOrEnv: true,
      adHocExecutionCount: 0,
      capabilityNudgeCount: 0,
      loopNotice,
      pollingNotice
    })
    return outcome.guidance ? { additionalContext: outcome.guidance } : undefined
  }

  onSessionStop(event: SessionStopEvent, ctx?: unknown): SessionStopEventResult | undefined {
    const extracted = extractMessageText(event.last_assistant_message)
    const incompleteTodos = this.resolveIncompleteTodos(ctx)
    const decision = inspectPrematureStop({
      text: extracted.text,
      stopReason: extracted.stopReason,
      hasToolCalls: extracted.hasToolCalls,
      hasNonTextOutput: extracted.hasNonTextOutput,
      toolCallsInRun: this.toolCallsInRun,
      awaitingUserOrBackground: this.isAwaitingUserOrBackground(),
      backgroundJobStarted: this.hasActiveBackgroundRuns(ctx),
      planModeActive: this.isPlanModeActive?.(ctx) === true,
      incompleteTodoCount: incompleteTodos.length,
      incompleteTodoSamples: incompleteTodos.slice(0, 5),
      consecutiveContinuations: this.consecutiveContinuations,
      totalContinuations: this.totalContinuations,
      signalAborted: Boolean(event.signal?.aborted)
    })
    if (!decision.continue) {
      const stopReasonAllowsGuard =
        extracted.stopReason === undefined || extracted.stopReason === 'stop'
      if (
        !event.signal?.aborted &&
        stopReasonAllowsGuard &&
        !extracted.hasToolCalls &&
        !this.isAwaitingUserOrBackground() &&
        !this.hasActiveBackgroundRuns(ctx) &&
        this.isPlanModeActive?.(ctx) !== true &&
        this.consecutiveContinuations < MAX_CONSECUTIVE_HARNESS_CONTINUATIONS &&
        this.totalContinuations < MAX_PROMPT_HARNESS_CONTINUATIONS
      ) {
        const intents = this.getMethodIntents?.(ctx) ?? []
        if (intents.length > 0) {
          const verdict = verifyMethodConstraintsForCompletion({
            intents,
            executions: this.evidenceStore.listExecutions()
          })
          if (!verdict.canComplete) {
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
        }
      }
      return undefined
    }
    this.consecutiveContinuations += 1
    this.totalContinuations += 1
    return { continue: true, additionalContext: decision.additionalContext }
  }
}

export function createExecutionHarnessExtension(
  options: ExecutionHarnessOptions = {}
): ExtensionFactory {
  return (pi) => {
    const tracker = new HarnessTracker(options)
    const activeToolSet = (): ReadonlySet<string> => {
      try {
        return new Set(pi.getActiveTools?.() ?? [])
      } catch {
        return new Set()
      }
    }

    pi.on('before_agent_start', (event, ctx) => {
      if (isMainAgentContext(ctx)) {
        tracker.onBeforeAgentStart((event as { prompt?: unknown } | undefined)?.prompt)
      }
      return undefined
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
