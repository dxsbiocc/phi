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
  MISSING_DEP_ERROR_RE,
  PollingCircuitBreaker,
  ToolLoopGuard,
  activeWrapperOverlapBlockReason,
  extractBashCommandTerms,
  extractEnvRequestPackageNames,
  extractMissingDependencyTerms,
  extractWriteScriptCommandTerms,
  inspectOrphanBackgroundRunsOnStop,
  inspectPrematureStop,
  inspectToolResultGuidance,
  isAdHocCodeOrDownloadCall,
  isBackgroundToolInvocation,
  isPhiCapabilityDiscoveryTool,
  isUserWaitOrReviewTool,
  midRunWrapperBlockReason,
  preRoutedCapabilityBlockReason,
  toolPreflightReason,
  unmanagedPackageInstallReason,
  type ActiveWrapperRunInfo,
  type PreRoutedCapabilityHint
} from '../lib/execution-harness'
import type { WriteLeaseStore } from '../../../agents/write-leases'
import { classifyXdevCall } from '../lib/rpc-xdev'
import { normalizeToolFamilyAlias } from '../../../packages/capability-matcher'

export interface ExecutionHarnessOptions {
  now?: () => number
  getPreRoutedCapabilities?: () => readonly PreRoutedCapabilityHint[]
  matchCapabilitiesForTerms?: (terms: readonly string[]) => readonly PreRoutedCapabilityHint[]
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
  private orphanWrapperNoticeSent = false
  private readonly toolStartTimes = new Map<string, number>()
  private readonly loopGuard = new ToolLoopGuard()
  private readonly pollingBreaker = new PollingCircuitBreaker()
  private readonly acknowledgedSoftEpochs = new Map<string, number>()
  private readonly nudgedWrapperIds = new Set<string>()
  private readonly checkedCapabilityTerms = new Set<string>()
  private readonly warnedActiveWrapperRunIds = new Set<string>()
  private readonly pendingWrapperToolTasks = new Map<string, string>()
  private readonly delegatedWrapperTaskByRunId = new Map<string, string>()
  private readonly getPreRoutedCapabilities?: () => readonly PreRoutedCapabilityHint[]
  private readonly matchCapabilitiesForTerms?: (
    terms: readonly string[]
  ) => readonly PreRoutedCapabilityHint[]
  private readonly getActiveWrapperRuns?: () => readonly ActiveWrapperRunInfo[]
  private readonly writeLeases?: WriteLeaseStore

  constructor(
    private readonly now: () => number,
    options: ExecutionHarnessOptions = {}
  ) {
    this.getPreRoutedCapabilities = options.getPreRoutedCapabilities
    this.matchCapabilitiesForTerms = options.matchCapabilitiesForTerms
    this.getActiveWrapperRuns = options.getActiveWrapperRuns
    this.writeLeases = options.writeLeases
  }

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
    this.orphanWrapperNoticeSent = false
    this.toolStartTimes.clear()
    this.loopGuard.reset()
    this.pollingBreaker.reset()
    this.pruneAcknowledgedSoftEpochs()
    this.nudgedWrapperIds.clear()
    this.checkedCapabilityTerms.clear()
    this.warnedActiveWrapperRunIds.clear()
    this.pendingWrapperToolTasks.clear()
  }

  private pruneAcknowledgedSoftEpochs(): void {
    if (!this.writeLeases) {
      this.acknowledgedSoftEpochs.clear()
      return
    }
    for (const runId of this.acknowledgedSoftEpochs.keys()) {
      if (!this.writeLeases.get(runId)) this.acknowledgedSoftEpochs.delete(runId)
    }
  }

  private resolveActiveWrapperRuns(): ActiveWrapperRunInfo[] {
    const active: readonly ActiveWrapperRunInfo[] = this.getActiveWrapperRuns
      ? this.getActiveWrapperRuns()
      : this.writeLeases
        ? this.writeLeases
            .list()
            .map((lease) => ({ id: lease.runId, task: '', agentName: lease.agentName }))
        : []
    const activeIds = new Set(active.map((run) => run.id))
    for (const trackedId of this.delegatedWrapperTaskByRunId.keys()) {
      if (!activeIds.has(trackedId)) this.delegatedWrapperTaskByRunId.delete(trackedId)
    }
    return active.map((run) => {
      const delegated = this.delegatedWrapperTaskByRunId.get(run.id)
      if (!delegated || delegated === run.task) return run
      return { ...run, task: `${run.task}\n${delegated}` }
    })
  }

  private hasActiveBackgroundRuns(): boolean {
    if (this.getActiveWrapperRuns) return this.getActiveWrapperRuns().length > 0
    if (this.writeLeases) return this.writeLeases.list().length > 0
    return this.backgroundJobStarted
  }

  private checkActiveRunOverlap(event: ToolCallEvent): string | undefined {
    if (this.writeLeases) {
      this.pruneAcknowledgedSoftEpochs()
      return this.writeLeases.findMainOverlapConflict({
        toolName: event.toolName,
        args: event.input,
        acknowledgedSoftEpochs: this.acknowledgedSoftEpochs
      })?.reason
    }
    const overlap = activeWrapperOverlapBlockReason({
      toolName: event.toolName,
      args: event.input,
      activeWrapperRuns: this.resolveActiveWrapperRuns(),
      alreadyWarnedRunIds: this.warnedActiveWrapperRunIds
    })
    if (!overlap) return undefined
    this.warnedActiveWrapperRunIds.add(overlap.runId)
    return overlap.reason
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
    const overlapReason = this.checkActiveRunOverlap(event)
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
    const midRunWrapperResult = this.checkMidRunWrapperGate(event, activeTools)
    if (midRunWrapperResult) return midRunWrapperResult
    const loopReason = this.loopGuard.checkBeforeToolCall({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      args: event.input,
      activeTools
    })
    return loopReason ? { block: true, reason: loopReason } : undefined
  }

  private checkMidRunWrapperGate(
    event: ToolCallEvent,
    activeTools: ReadonlySet<string>
  ): ToolCallEventResult | undefined {
    if (!this.matchCapabilitiesForTerms) return undefined
    const source =
      event.toolName === 'env_request'
        ? ('env_request' as const)
        : event.toolName === 'bash'
          ? ('bash' as const)
          : event.toolName === 'write'
            ? ('write' as const)
            : undefined
    if (!source) return undefined

    const rawTerms =
      source === 'env_request'
        ? extractEnvRequestPackageNames(event.input)
        : source === 'write'
          ? extractWriteScriptCommandTerms(event.input)
          : extractBashCommandTerms(
              event.input &&
                typeof event.input === 'object' &&
                typeof (event.input as { command?: unknown }).command === 'string'
                ? (event.input as { command: string }).command
                : ''
            )
    const terms = rawTerms.filter((term) => {
      if (this.checkedCapabilityTerms.has(term)) return false
      const alias = normalizeToolFamilyAlias(term)
      return !alias || !this.checkedCapabilityTerms.has(alias)
    })
    if (terms.length === 0) return undefined

    const matched = this.matchCapabilitiesForTerms(terms).filter((hint) => {
      const id = hint.id.toLowerCase()
      return !this.nudgedWrapperIds.has(id) && !this.checkedCapabilityTerms.has(id)
    })
    if (matched.length === 0) return undefined

    const actionable = matched.filter((hint) =>
      hint.installed ? activeTools.has('Wrapper') : activeTools.has('capability_search')
    )
    if (actionable.length === 0) return undefined

    const reason = midRunWrapperBlockReason({
      source,
      matchedCapabilities: actionable,
      activeTools
    })
    if (!reason) return undefined

    for (const hint of actionable.slice(0, 3)) this.nudgedWrapperIds.add(hint.id.toLowerCase())
    this.loopGuard.markCallBlocked(event.toolCallId)
    return { block: true, reason }
  }

  onToolStart(event: ToolExecutionStartEvent): void {
    this.toolCallsInRun += 1
    this.toolCallsInTurn += 1
    this.toolStartTimes.set(event.toolCallId, this.now())
    const { effectiveToolName, effectiveArgs } = unwrapXdevArgs(event.toolName, event.args)
    if (
      /^[A-Z][A-Za-z0-9_-]*$/.test(effectiveToolName) &&
      effectiveArgs &&
      typeof effectiveArgs === 'object' &&
      typeof (effectiveArgs as { task?: unknown }).task === 'string'
    ) {
      this.pendingWrapperToolTasks.set(event.toolCallId, (effectiveArgs as { task: string }).task)
    }
    const readPath =
      event.toolName === 'read' && event.args && typeof event.args === 'object'
        ? (event.args as { path?: unknown }).path
        : undefined
    const isSkillRead = typeof readPath === 'string' && readPath.startsWith('skill://')
    if (isPhiCapabilityDiscoveryTool(effectiveToolName) || isSkillRead) {
      this.discoveredCapabilities = true
    }
    this.recordCheckedCapabilityArgs(effectiveToolName, effectiveArgs)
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

  private recordCheckedCapabilityArgs(toolName: string, args: unknown): void {
    if (!args || typeof args !== 'object') return
    const record = args as {
      query?: unknown
      reason?: unknown
      task?: unknown
      candidateId?: unknown
      id?: unknown
      wrapperId?: unknown
      wrapper?: unknown
    }
    if (toolName === 'capability_search') this.recordCheckedText(record.query)
    else if (toolName === 'capability_install') {
      this.recordCheckedText(record.reason)
      this.recordCheckedText(record.id)
      this.recordCheckedText(record.candidateId)
    } else if (toolName === 'Wrapper') {
      this.recordCheckedText(record.task)
      this.recordCheckedText(record.wrapperId)
      this.recordCheckedText(record.wrapper)
    }
  }

  private recordCheckedCandidates(candidates: unknown): void {
    if (!Array.isArray(candidates)) return
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== 'object') continue
      this.recordCheckedText((candidate as { id?: unknown }).id)
      this.recordCheckedText((candidate as { packageId?: unknown }).packageId)
    }
  }

  private recordCheckedResultCapabilities(toolName: string, resultText: string): void {
    if (toolName !== 'capability_search' && toolName !== 'capability_install') return
    const trimmed = resultText.trim()
    if (!trimmed.startsWith('{')) return
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object') return
      const record = parsed as { id?: unknown; packageId?: unknown; candidates?: unknown }
      this.recordCheckedText(record.id)
      this.recordCheckedText(record.packageId)
      this.recordCheckedCandidates(record.candidates)
    } catch {
      // Non-JSON tool output is ignored.
    }
  }

  private recordCheckedText(text: unknown): void {
    if (typeof text !== 'string') return
    for (const raw of text.toLowerCase().match(/[a-z0-9._-]+/g) ?? []) {
      this.checkedCapabilityTerms.add(raw)
      const stripped = raw.replace(/\.(?:pl|py|sh)$/, '')
      if (stripped) this.checkedCapabilityTerms.add(stripped)
      const alias = normalizeToolFamilyAlias(stripped)
      if (alias) this.checkedCapabilityTerms.add(alias)
    }
  }

  private recordDelegatedTaskFromResult(event: ToolResultEvent, resultText: string): void {
    const pendingWrapperTask = this.pendingWrapperToolTasks.get(event.toolCallId)
    this.pendingWrapperToolTasks.delete(event.toolCallId)
    if (!pendingWrapperTask || event.isError) return
    const details = (event as { details?: unknown }).details
    const runIdFromDetails =
      details &&
      typeof details === 'object' &&
      (details as { kind?: unknown }).kind === 'agent_started' &&
      typeof (details as { runId?: unknown }).runId === 'string'
        ? (details as { runId: string }).runId
        : undefined
    const startedRunId = runIdFromDetails ?? resultText.match(/\bas run (run_\d+)\b/)?.[1]
    if (startedRunId) this.delegatedWrapperTaskByRunId.set(startedRunId, pendingWrapperTask)
  }

  private acknowledgeSteerLease(toolName: string, args: unknown, isError: boolean): void {
    if (toolName !== 'agent_steer' || isError || !this.writeLeases) return
    const steeredId =
      args && typeof args === 'object' && typeof (args as { id?: unknown }).id === 'string'
        ? (args as { id: string }).id.trim()
        : ''
    if (!steeredId) return
    const lease = this.writeLeases.get(steeredId)
    if (lease) this.acknowledgedSoftEpochs.set(steeredId, lease.steerEpoch)
  }

  private matchMissingCapabilities(
    toolName: string,
    resultText: string
  ): readonly PreRoutedCapabilityHint[] | undefined {
    if (
      !this.matchCapabilitiesForTerms ||
      (toolName !== 'eval' && toolName !== 'bash') ||
      !MISSING_DEP_ERROR_RE.test(resultText)
    ) {
      return undefined
    }
    const missingTerms = extractMissingDependencyTerms(resultText)
    return missingTerms.length > 0 ? this.matchCapabilitiesForTerms(missingTerms) : undefined
  }

  onToolResult(
    event: ToolResultEvent,
    activeTools: ReadonlySet<string>
  ): ToolResultEventResult | undefined {
    const startedAt = this.toolStartTimes.get(event.toolCallId)
    this.toolStartTimes.delete(event.toolCallId)
    const durationMs = startedAt !== undefined ? Math.max(0, this.now() - startedAt) : 0
    const resultText = extractResultText(event.content)
    const { effectiveToolName, effectiveArgs } = unwrapXdevArgs(event.toolName, event.input)
    this.recordDelegatedTaskFromResult(event, resultText)
    this.acknowledgeSteerLease(effectiveToolName, effectiveArgs, event.isError)
    this.recordCheckedResultCapabilities(effectiveToolName, resultText)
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
    const matchedMissingCapabilities = this.matchMissingCapabilities(event.toolName, resultText)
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
      loopNotice,
      pollingNotice,
      matchedMissingCapabilities
    })
    if (outcome.incrementCapabilityNudge) this.capabilityNudgeCount += 1
    return outcome.guidance ? { additionalContext: outcome.guidance } : undefined
  }

  onSessionStop(event: SessionStopEvent): SessionStopEventResult | undefined {
    const extracted = extractMessageText(event.last_assistant_message)
    const activeRuns = this.resolveActiveWrapperRuns()
    const decision = inspectPrematureStop({
      text: extracted.text,
      stopReason: extracted.stopReason,
      hasToolCalls: extracted.hasToolCalls,
      hasNonTextOutput: extracted.hasNonTextOutput,
      toolCallsInRun: this.toolCallsInRun,
      awaitingUserOrBackground: this.awaitingUserOrBackground,
      backgroundJobStarted: this.backgroundJobStarted || activeRuns.length > 0,
      consecutiveContinuations: this.consecutiveContinuations,
      totalContinuations: this.totalContinuations,
      signalAborted: Boolean(event.signal?.aborted)
    })
    if (decision.continue) {
      this.consecutiveContinuations += 1
      this.totalContinuations += 1
      return { continue: true, additionalContext: decision.additionalContext }
    }
    const orphanDecision = inspectOrphanBackgroundRunsOnStop({
      text: extracted.text,
      hasToolCalls: extracted.hasToolCalls,
      awaitingUserOrBackground: this.awaitingUserOrBackground,
      signalAborted: Boolean(event.signal?.aborted),
      orphanWrapperNoticeSent: this.orphanWrapperNoticeSent,
      consecutiveContinuations: this.consecutiveContinuations,
      totalContinuations: this.totalContinuations,
      activeWrapperRuns: activeRuns
    })
    if (!orphanDecision.continue) return undefined
    this.orphanWrapperNoticeSent = true
    this.consecutiveContinuations += 1
    this.totalContinuations += 1
    return { continue: true, additionalContext: orphanDecision.additionalContext }
  }
}

export function createExecutionHarnessExtension(
  options: ExecutionHarnessOptions = {}
): ExtensionFactory {
  const now = options.now ?? Date.now
  return (pi) => {
    const tracker = new HarnessTracker(now, options)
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
