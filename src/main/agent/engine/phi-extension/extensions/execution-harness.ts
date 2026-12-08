import type {
  ExtensionFactory,
  SessionStopEvent,
  SessionStopEventResult,
  ToolCallEvent,
  ToolCallEventResult,
  ToolExecutionStartEvent,
  ToolResultEvent,
  ToolResultEventResult
} from '@oh-my-pi/pi-coding-agent'

import {
  PollingCircuitBreaker,
  ToolLoopGuard,
  inspectPrematureStop,
  inspectToolResultGuidance,
  isBackgroundToolInvocation,
  isUserWaitOrReviewTool,
  toolPreflightReason,
  unmanagedPackageInstallReason,
  type ActiveWrapperRunInfo,
  type PreRoutedCapabilityHint
} from '../lib/execution-harness'
import type { WriteLeaseStore } from '../../../agents/write-leases'
import { classifyXdevCall } from '../lib/rpc-xdev'

export interface ExecutionHarnessOptions {
  now?: () => number
  /** @deprecated Heuristic pre-routing removed; kept optional for caller compatibility. */
  getPreRoutedCapabilities?: () => readonly PreRoutedCapabilityHint[]
  /** @deprecated Heuristic mid-run wrapper gate removed; kept optional for caller compatibility. */
  matchCapabilitiesForTerms?: (terms: readonly string[]) => readonly PreRoutedCapabilityHint[]
  /** @deprecated Heuristic prose overlap removed; kept optional for caller compatibility. */
  getActiveWrapperRuns?: () => readonly ActiveWrapperRunInfo[]
  writeLeases?: WriteLeaseStore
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

function unwrapXdevArgs(
  toolName: string,
  args: unknown
): {
  effectiveToolName: string
  effectiveArgs: unknown
} {
  const xdev = classifyXdevCall(toolName, args)
  if (xdev?.kind !== 'dispatch') return { effectiveToolName: toolName, effectiveArgs: args }
  let effectiveArgs: unknown = args
  if (
    args &&
    typeof args === 'object' &&
    typeof (args as { content?: unknown }).content === 'string'
  ) {
    try {
      effectiveArgs = JSON.parse((args as { content: string }).content) as unknown
    } catch {
      effectiveArgs = args
    }
  }
  return { effectiveToolName: xdev.name, effectiveArgs }
}

function isMainAgentContext(ctx: unknown): boolean {
  if (!ctx || typeof ctx !== 'object') return true
  const agent = (ctx as { agent?: { kind?: unknown } }).agent
  return agent?.kind === undefined || agent.kind === 'main'
}

class HarnessTracker {
  private toolCallsInRun = 0
  private toolCallsInTurn = 0
  private awaitingUserOrBackground = false
  private backgroundJobStarted = false
  private consecutiveContinuations = 0
  private totalContinuations = 0
  private readonly loopGuard = new ToolLoopGuard()
  private readonly pollingBreaker = new PollingCircuitBreaker()
  private readonly writeLeases?: WriteLeaseStore

  constructor(options: ExecutionHarnessOptions = {}) {
    this.writeLeases = options.writeLeases
  }

  resetRun(): void {
    this.toolCallsInRun = 0
    this.toolCallsInTurn = 0
    this.awaitingUserOrBackground = false
    this.backgroundJobStarted = false
    this.consecutiveContinuations = 0
    this.totalContinuations = 0
    this.loopGuard.reset()
    this.pollingBreaker.reset()
  }

  private hasActiveBackgroundRuns(): boolean {
    if (this.writeLeases) return this.writeLeases.list().length > 0
    return this.backgroundJobStarted
  }

  startTurn(): void {
    this.toolCallsInTurn = 0
  }

  endTurn(): void {
    if (this.toolCallsInTurn > 0) this.consecutiveContinuations = 0
  }

  onToolCall(
    event: ToolCallEvent,
    activeTools: ReadonlySet<string>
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
    const { effectiveToolName, effectiveArgs } = unwrapXdevArgs(event.toolName, event.input)
    const pollBlock = this.pollingBreaker.beforeToolCall({
      toolName: effectiveToolName,
      args: effectiveArgs,
      hasActiveBackgroundRuns: this.hasActiveBackgroundRuns()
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
    const { effectiveToolName } = unwrapXdevArgs(event.toolName, event.args)
    if (isUserWaitOrReviewTool(effectiveToolName)) {
      this.awaitingUserOrBackground = true
    } else if (isBackgroundToolInvocation(event.toolName, event.args)) {
      this.awaitingUserOrBackground = true
      this.backgroundJobStarted = true
    } else {
      this.awaitingUserOrBackground = false
    }
  }

  onToolResult(
    event: ToolResultEvent,
    activeTools: ReadonlySet<string>
  ): ToolResultEventResult | undefined {
    const resultText = extractResultText(event.content)
    const { effectiveToolName, effectiveArgs } = unwrapXdevArgs(event.toolName, event.input)
    if (isBackgroundToolInvocation(event.toolName, event.input, resultText)) {
      this.awaitingUserOrBackground = true
      this.backgroundJobStarted = true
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
      hasActiveBackgroundRuns: this.hasActiveBackgroundRuns()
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

  onSessionStop(event: SessionStopEvent): SessionStopEventResult | undefined {
    const extracted = extractMessageText(event.last_assistant_message)
    const decision = inspectPrematureStop({
      text: extracted.text,
      stopReason: extracted.stopReason,
      hasToolCalls: extracted.hasToolCalls,
      hasNonTextOutput: extracted.hasNonTextOutput,
      toolCallsInRun: this.toolCallsInRun,
      awaitingUserOrBackground: this.awaitingUserOrBackground,
      backgroundJobStarted: this.backgroundJobStarted || this.hasActiveBackgroundRuns(),
      consecutiveContinuations: this.consecutiveContinuations,
      totalContinuations: this.totalContinuations,
      signalAborted: Boolean(event.signal?.aborted)
    })
    if (!decision.continue) return undefined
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

    pi.on('before_agent_start', () => {
      tracker.resetRun()
      return undefined
    })
    pi.on('turn_start', () => tracker.startTurn())
    pi.on('turn_end', () => tracker.endTurn())
    pi.on('tool_call', (event, ctx) =>
      isMainAgentContext(ctx) ? tracker.onToolCall(event, activeToolSet()) : undefined
    )
    pi.on('tool_execution_start', (event, ctx) => {
      if (isMainAgentContext(ctx)) tracker.onToolStart(event)
    })
    pi.on('tool_result', (event, ctx) =>
      isMainAgentContext(ctx) ? tracker.onToolResult(event, activeToolSet()) : undefined
    )
    pi.on('session_stop', (event, ctx) =>
      isMainAgentContext(ctx) ? tracker.onSessionStop(event) : undefined
    )
  }
}
