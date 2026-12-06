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
  ToolLoopGuard,
  inspectPrematureStop,
  inspectToolResultGuidance,
  isAdHocCodeOrDownloadCall,
  isBackgroundToolInvocation,
  isPhiCapabilityDiscoveryTool,
  isUserWaitOrReviewTool,
  preRoutedCapabilityBlockReason,
  toolPreflightReason,
  unmanagedPackageInstallReason,
  type PreRoutedCapabilityHint
} from '../lib/execution-harness'
import { classifyXdevCall } from '../lib/rpc-xdev'

export interface ExecutionHarnessOptions {
  now?: () => number
  getPreRoutedCapabilities?: () => readonly PreRoutedCapabilityHint[]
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
  private discoveredCapabilities = false
  private preCallGateBlockedInRun = false
  private toolCallsInRun = 0
  private toolCallsInTurn = 0
  private adHocExecutionCount = 0
  private capabilityNudgeCount = 0
  private awaitingUserOrBackground = false
  private backgroundJobStarted = false
  private consecutiveContinuations = 0
  private totalContinuations = 0
  private readonly toolStartTimes = new Map<string, number>()
  private readonly loopGuard = new ToolLoopGuard()

  constructor(
    private readonly now: () => number,
    private readonly getPreRoutedCapabilities?: () => readonly PreRoutedCapabilityHint[]
  ) {}

  resetRun(): void {
    this.discoveredCapabilities = false
    this.preCallGateBlockedInRun = false
    this.toolCallsInRun = 0
    this.toolCallsInTurn = 0
    this.adHocExecutionCount = 0
    this.capabilityNudgeCount = 0
    this.awaitingUserOrBackground = false
    this.backgroundJobStarted = false
    this.consecutiveContinuations = 0
    this.totalContinuations = 0
    this.toolStartTimes.clear()
    this.loopGuard.reset()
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
    const preRoutedCapabilities = this.getPreRoutedCapabilities?.() ?? []
    const preRoutedReason = preRoutedCapabilityBlockReason({
      toolName: event.toolName,
      input: event.input,
      activeTools,
      preRoutedCapabilities,
      discoveredCapabilities: this.discoveredCapabilities,
      preCallGateBlockedInRun: this.preCallGateBlockedInRun
    })
    if (preRoutedReason) {
      this.preCallGateBlockedInRun = true
      this.loopGuard.markCallBlocked(event.toolCallId)
      return { block: true, reason: preRoutedReason }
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
    this.toolStartTimes.set(event.toolCallId, this.now())
    const xdev = classifyXdevCall(event.toolName, event.args)
    const effectiveToolName = xdev?.kind === 'dispatch' ? xdev.name : event.toolName
    const readPath =
      event.toolName === 'read' && event.args && typeof event.args === 'object'
        ? (event.args as { path?: unknown }).path
        : undefined
    const isSkillRead = typeof readPath === 'string' && readPath.startsWith('skill://')
    if (isPhiCapabilityDiscoveryTool(effectiveToolName) || isSkillRead) {
      this.discoveredCapabilities = true
    }
    if (isAdHocCodeOrDownloadCall(event.toolName, event.args)) this.adHocExecutionCount += 1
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
    const startedAt = this.toolStartTimes.get(event.toolCallId)
    this.toolStartTimes.delete(event.toolCallId)
    const durationMs = startedAt !== undefined ? Math.max(0, this.now() - startedAt) : 0
    const resultText = extractResultText(event.content)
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
    const outcome = inspectToolResultGuidance({
      toolName: event.toolName,
      args: event.input,
      resultText,
      isError: event.isError,
      durationMs,
      activeTools,
      discoveredCapabilitiesOrEnv: this.discoveredCapabilities,
      adHocExecutionCount: this.adHocExecutionCount,
      capabilityNudgeCount: this.capabilityNudgeCount,
      loopNotice
    })
    if (outcome.incrementCapabilityNudge) this.capabilityNudgeCount += 1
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
      backgroundJobStarted: this.backgroundJobStarted,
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
  const now = options.now ?? Date.now
  return (pi) => {
    const tracker = new HarnessTracker(now, options.getPreRoutedCapabilities)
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
