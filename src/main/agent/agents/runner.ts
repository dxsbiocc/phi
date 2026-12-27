/**
 * Drives one sub-agent session to completion. The session itself is
 * injected (`createSession`), so this stays free of SDK/worker internals and is
 * testable with a fake — see tests/phi-agents.test.ts.
 */

import { isPhiEventType } from '../engine/events'
import type { PhiAgentEvent } from '../engine/types'
import {
  isGenericProviderErrorMessage,
  parseProviderErrorDetail,
  type ProviderErrorDetail,
  type ProviderErrorKind
} from '../../../shared/providerErrors'
import { checkScientificCompletion } from './research-evidence'
import { AgentUsageCollector, type AgentRunStatus, type AgentRunUsageRecord } from './usage'
import { isRecord } from '../../../shared/guards'
import { extractToolText } from '../../../shared/toolPayloadText'
import { isIsolatedAuditComputeAgent } from '../../../shared/planRunTypes'
import { PlanHostBlockedError, type PlanCapabilityBlock } from './plan-host-block'

export interface AuditWorkspaceDriftReport {
  drifted: boolean
  added: string[]
  modified: string[]
  removed: string[]
  truncated: boolean
}

/** The Phi session contract used to drive a specialist. */
export interface AgentSessionLike {
  subscribe(listener: (event: PhiAgentEvent) => void): () => void
  prompt(text: string, options?: { images?: AgentImage[] }): Promise<boolean | void>
  /** Queues a message that reaches the agent mid-run, after its current tool call. */
  steer?(text: string): Promise<void>
  abort(): Promise<void>
  dispose(): Promise<void> | void
  /** Trusted host capability denial; never inferred from model/tool prose. */
  getUnresolvedPlanHostBlock?(): PlanCapabilityBlock | undefined
  /** Unexpected project workspace changes detected during an isolated audit run. */
  getAuditWorkspaceDrift?(): AuditWorkspaceDriftReport | undefined
  asyncJobManager?: { cancelAll(filter?: unknown, reason?: unknown): void }
  getLastAssistantMessage():
    | {
        stopReason?: string
        errorMessage?: string
        providerError?: unknown
        errorStatus?: unknown
        content?: unknown
      }
    | undefined
}

export interface AgentImage {
  type: 'image'
  data: string
  mimeType: string
}

const PROVIDER_ERROR_KIND_DIAGNOSTIC: Readonly<Record<ProviderErrorKind, string>> = {
  billing: 'insufficient balance or quota',
  cursor_limit: 'Cursor usage limit reached',
  cursor_transport: 'Cursor HTTP/2 connection failed',
  rate_limit: 'rate limit exceeded',
  authentication: 'authentication failed',
  configuration: 'model unavailable or not configured',
  context_length: 'context length exceeded',
  service_unavailable: 'service unavailable',
  network: 'network error',
  unknown: ''
}

function buildAssistantModelError(message: {
  errorMessage?: string
  providerError?: unknown
  errorStatus?: unknown
}): Error {
  const rawMessage = typeof message.errorMessage === 'string' ? message.errorMessage.trim() : ''
  const parsedProviderError = parseProviderErrorDetail(message.providerError)
  const rawStatus =
    typeof message.errorStatus === 'number' &&
    Number.isInteger(message.errorStatus) &&
    message.errorStatus >= 400 &&
    message.errorStatus <= 599
      ? message.errorStatus
      : undefined
  const httpStatus = parsedProviderError?.httpStatus ?? rawStatus
  let text = rawMessage || 'The agent stopped with a model error.'
  if (!rawMessage || isGenericProviderErrorMessage(rawMessage)) {
    const kindSummary = parsedProviderError
      ? PROVIDER_ERROR_KIND_DIAGNOSTIC[parsedProviderError.kind]
      : ''
    const statusSuffix = httpStatus !== undefined ? ` (HTTP ${httpStatus})` : ''
    if (kindSummary) {
      text = `Model request failed: ${kindSummary}${statusSuffix}`
    } else if (httpStatus !== undefined) {
      text = `Model request failed${statusSuffix}`
    } else if (rawMessage) {
      text = rawMessage
    }
  }
  const error = new Error(text) as Error & {
    providerError?: ProviderErrorDetail
    errorStatus?: number
  }
  if (parsedProviderError) error.providerError = parsedProviderError
  if (httpStatus !== undefined) error.errorStatus = httpStatus
  return error
}

export type AgentSteerSource = 'user' | 'main_agent'

/** What a caller can do to a run while it is in flight. */
export interface AgentRunControl {
  steer(text: string, source?: AgentSteerSource): Promise<void>
}

export interface AgentRunRequest {
  task: string
  planStep?: true
  planRunId?: string
  stepId?: string
  researchQuestion?: string
  /** User-facing run label. The selected Phi definition remains the execution identity. */
  displayName?: string
  images?: AgentImage[]
  /** The registry's id for this run; carried into the usage record. */
  runId?: string
  signal?: AbortSignal
  onProgress?: (line: string) => void
  onToolStep?: (step: AgentRunToolStep) => void
  /** Called with raw PhiAgentEvents (with consecutive text/thinking deltas coalesced). */
  onSessionEvent?: (event: PhiAgentEvent) => void
  /** Called once the session exists, so the caller can steer the run from then on. */
  onControl?: (control: AgentRunControl) => void
  /**
   * Drains steers buffered while queued/starting so they can be folded atomically
   * into the initial prompt instead of calling `session.steer()` on an idle session.
   */
  drainBufferedSteers?: () => Array<{ message: string; source: AgentSteerSource }>
  /** Called when the session finishes consuming a steering user message. */
  onSteerConsumed?: () => void
}

export interface AgentRunResult {
  text: string
  toolCalls: number
}

export type AgentToolStepStatus = 'running' | 'done' | 'error'

export interface AgentRunToolStep {
  id: string
  toolName: string
  status: AgentToolStepStatus
  args?: unknown
  output?: string
  error?: string
  createdAt?: string
  completedAt?: string
}

export class AgentCancelledError extends Error {
  constructor(readonly agent: string) {
    super(`The ${agent} agent was cancelled.`)
    this.name = 'AgentCancelledError'
  }
}

export class AgentTimeoutError extends Error {
  constructor(
    readonly agent: string,
    readonly timeoutMs: number
  ) {
    super(`The ${agent} agent timed out after ${Math.round(timeoutMs / 60000)} minute(s).`)
    this.name = 'AgentTimeoutError'
  }
}

// A backstop, not a run limit: stopping is reliable (wrapper_run kills Nextflow's process
// group), and real pipelines such as nf-core/rnaseq routinely take hours.
const DEFAULT_TIMEOUT_MS = 3 * 60 * 60 * 1000
// Independent audits should converge quickly rather than branching into multi-hour research.
export const DEFAULT_AUDIT_TIMEOUT_MS = 10 * 60 * 1000
export const DEFAULT_AUDIT_SOFT_WRAP_UP_MS = 4 * 60 * 1000
export const DEFAULT_AUDIT_SOFT_WRAP_UP_TOOL_CALLS = 18
const AUDIT_SOFT_WRAP_UP_MESSAGE =
  'Audit budget reached. Stop opening new scripts or exploratory checks. Synthesize the evidence you have already gathered and emit your final structured audit report now, noting any unchecked items under Audit Scope & Unverified Assumptions.'
export const DEFAULT_DELTA_COALESCE_MS = 80
const MAX_PROGRESS_LENGTH = 120

const FORWARDED_SESSION_EVENT_TYPES = new Set<string>([
  'message_start',
  'message_update',
  'message_end',
  'tool_execution_start',
  'tool_execution_update',
  'tool_execution_end',
  'auto_compaction_start',
  'auto_compaction_end',
  'manual_compaction_start',
  'manual_compaction_end',
  'auto_retry_start',
  'auto_retry_end',
  'turn_start',
  'turn_end',
  'notice'
])

type CoalesceableMessageUpdate = Extract<PhiAgentEvent, { type: 'message_update' }>

interface PendingSessionDelta {
  deltaType: 'thinking_delta' | 'text_delta'
  contentIndex: number | undefined
  chunks: string[]
  latestEvent: CoalesceableMessageUpdate
}

function compactDeltaEvent(event: PhiAgentEvent, delta: string): PhiAgentEvent {
  if (!isPhiEventType(event, 'message_update')) return event
  const ame = event.assistantMessageEvent
  return {
    type: 'message_update',
    ...(typeof event.createdAt === 'string' ? { createdAt: event.createdAt } : {}),
    message: {
      role: 'assistant',
      content: []
    },
    assistantMessageEvent: {
      type: ame.type,
      ...(typeof ame.contentIndex === 'number' ? { contentIndex: ame.contentIndex } : {}),
      delta
    }
  } as unknown as PhiAgentEvent
}

function extractCoalesceableAssistantDelta(
  event: PhiAgentEvent,
  coalesceMs: number
): {
  event: CoalesceableMessageUpdate
  deltaType: 'thinking_delta' | 'text_delta'
  contentIndex: number | undefined
  delta: string
} | null {
  if (coalesceMs <= 0 || !isPhiEventType(event, 'message_update')) return null
  if (event.message.role !== 'assistant') return null
  const ame = event.assistantMessageEvent
  if (ame?.type !== 'thinking_delta' && ame?.type !== 'text_delta') return null
  if (typeof ame.delta !== 'string') return null
  const contentIndex =
    typeof ame.contentIndex === 'number' && Number.isFinite(ame.contentIndex)
      ? ame.contentIndex
      : undefined
  return { event, deltaType: ame.type, contentIndex, delta: ame.delta }
}

export function createSessionEventForwarder(
  onSessionEvent: ((event: PhiAgentEvent) => void) | undefined,
  coalesceMs: number,
  now: () => string
): {
  push: (event: PhiAgentEvent) => void
  flush: () => void
  dispose: () => void
} {
  if (!onSessionEvent) {
    return { push: () => undefined, flush: () => undefined, dispose: () => undefined }
  }

  let pending: PendingSessionDelta | null = null
  let timer: ReturnType<typeof setTimeout> | undefined

  const safeEmit = (event: PhiAgentEvent): void => {
    try {
      onSessionEvent(event)
    } catch {
      // A failing transcript sink must not abort or alter the subagent run.
    }
  }

  const clearPendingTimer = (): void => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }

  const flush = (): void => {
    clearPendingTimer()
    const current = pending
    if (!current) return
    pending = null
    const mergedDelta = current.chunks.length === 1 ? current.chunks[0]! : current.chunks.join('')
    safeEmit(compactDeltaEvent(current.latestEvent, mergedDelta))
  }

  const push = (rawEvent: PhiAgentEvent): void => {
    if (!FORWARDED_SESSION_EVENT_TYPES.has(rawEvent.type)) return
    const event = eventString(rawEvent.createdAt) ? rawEvent : { ...rawEvent, createdAt: now() }
    const coalesceable = extractCoalesceableAssistantDelta(event, coalesceMs)
    if (coalesceable) {
      if (
        pending &&
        (pending.deltaType !== coalesceable.deltaType ||
          pending.contentIndex !== coalesceable.contentIndex)
      ) {
        flush()
      }
      if (pending) {
        pending.chunks.push(coalesceable.delta)
        pending.latestEvent = coalesceable.event
      } else {
        pending = {
          deltaType: coalesceable.deltaType,
          contentIndex: coalesceable.contentIndex,
          chunks: [coalesceable.delta],
          latestEvent: coalesceable.event
        }
        timer = setTimeout(() => {
          timer = undefined
          flush()
        }, coalesceMs)
        timer.unref?.()
      }
      return
    }

    flush()
    safeEmit(event)
  }

  const dispose = (): void => {
    flush()
    clearPendingTimer()
  }

  return { push, flush, dispose }
}

/** Concatenates the text parts of an assistant message, ignoring thinking and tool calls. */
export function extractAssistantText(message: unknown): string {
  if (!isRecord(message)) return ''
  const { content } = message
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) =>
      isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? part.text : ''
    )
    .join('')
}

function errorTextFromToolResult(value: unknown): string {
  if (!isRecord(value)) return ''
  if (typeof value.errorMessage === 'string') return value.errorMessage
  if (typeof value.error === 'string') return value.error
  return ''
}

const PREVIEW_ARG_KEYS = ['id', 'run_id', 'query', 'command', 'path', 'file_path', 'pattern']

/** One short line describing a tool call, e.g. `wrapper_run nf-core/modules/fastqc`. */
export function describeToolStart(toolName: string, args: unknown): string {
  let preview = ''
  if (isRecord(args)) {
    const key = PREVIEW_ARG_KEYS.find((k) => typeof args[k] === 'string' && args[k])
    if (key) preview = String(args[key]).replace(/\s+/g, ' ').trim()
  }
  const line = preview ? `${toolName} ${preview}` : toolName
  return line.length > MAX_PROGRESS_LENGTH ? `${line.slice(0, MAX_PROGRESS_LENGTH - 1)}…` : line
}

function eventString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function eventToolCallId(event: { toolCallId?: string; id?: string }, fallback: string): string {
  return eventString(event.toolCallId) ?? eventString(event.id) ?? fallback
}

function optionalCreatedAt(
  value: string | undefined
): { createdAt: string } | Record<string, never> {
  return value ? { createdAt: value } : {}
}

/**
 * Wraps a steer instruction so it never begins with `/` (which OMP's slash command
 * and prompt template parsers could misinterpret when steering with file paths).
 */
export function formatAgentSteerPayload(
  text: string,
  source: AgentSteerSource = 'main_agent'
): string {
  return `<phi_steer source="${source}">\n${text}\n</phi_steer>`
}

function isConsumedSteeringMessage(message: unknown): boolean {
  return isRecord(message) && message.role === 'user' && message.steering === true
}

function cancelSessionAsyncJobs(session: AgentSessionLike, reason: string): void {
  try {
    session.asyncJobManager?.cancelAll?.(undefined, reason)
  } catch {
    // Failing async job cancellation must not prevent session abort.
  }
}

export function createAgentRunner(deps: {
  /** Agent name, used in error messages. */
  agent: string
  /** Canonical workspace on this execution host. */
  cwd?: string
  createSession: (request: {
    runId?: string
    signal?: AbortSignal
    planStep?: true
    planRunId?: string
    stepId?: string
  }) => Promise<AgentSessionLike>
  timeoutMs?: number
  /** Optional soft wrap-up timer (ms) that steers the specialist to conclude and emit its report. */
  softWrapUpMs?: number
  /** Optional soft wrap-up tool-call threshold that steers the specialist to conclude and emit its report. */
  softWrapUpToolCalls?: number
  /**
   * The current time as an ISO string. The SDK's events carry none, so a step is timed here:
   * without a start time a card cannot tell how long the step ran.
   */
  now?: () => string
  /** Called once when a run ends, however it ends, with what it cost. A throwing sink is ignored. */
  onUsage?: (record: AgentRunUsageRecord) => void
  /** Milliseconds, for durations; defaults to `Date.now`. */
  clock?: () => number
  /** Coalesce window for consecutive `thinking_delta` / `text_delta` session events. */
  deltaCoalesceMs?: number
}): (request: AgentRunRequest) => Promise<AgentRunResult> {
  const isAuditAgent = isIsolatedAuditComputeAgent(deps.agent)
  const timeoutMs = deps.timeoutMs ?? (isAuditAgent ? DEFAULT_AUDIT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS)
  const softWrapUpMs =
    deps.softWrapUpMs ?? (isAuditAgent ? DEFAULT_AUDIT_SOFT_WRAP_UP_MS : undefined)
  const softWrapUpToolCalls =
    deps.softWrapUpToolCalls ?? (isAuditAgent ? DEFAULT_AUDIT_SOFT_WRAP_UP_TOOL_CALLS : undefined)
  const deltaCoalesceMs = deps.deltaCoalesceMs ?? DEFAULT_DELTA_COALESCE_MS
  const now = deps.now ?? ((): string => new Date().toISOString())

  return async ({
    task,
    planStep,
    planRunId,
    stepId,
    researchQuestion,
    images,
    runId,
    signal,
    onProgress,
    onToolStep,
    onSessionEvent,
    onControl,
    drainBufferedSteers,
    onSteerConsumed
  }) => {
    if (signal?.aborted) throw new AgentCancelledError(deps.agent)

    const usage = new AgentUsageCollector({
      agent: deps.agent,
      task,
      ...(runId ? { runId } : {}),
      ...(deps.clock ? { clock: deps.clock } : {})
    })

    const timeoutController = new AbortController()
    const sessionSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal
    const session = await deps.createSession({
      ...(runId ? { runId } : {}),
      ...(planStep ? { planStep: true as const } : {}),
      ...(planRunId ? { planRunId } : {}),
      ...(stepId ? { stepId } : {}),
      signal: sessionSignal
    })
    if (signal?.aborted) {
      await Promise.resolve()
        .then(() => session.dispose())
        .catch(() => undefined)
      throw new AgentCancelledError(deps.agent)
    }
    const prePromptSteers: Array<{ message: string; source: AgentSteerSource }> = [
      ...(drainBufferedSteers?.() ?? [])
    ]
    let promptStarted = false
    onControl?.({
      steer: async (text, source) => {
        if (!session.steer) throw new Error(`The ${deps.agent} agent cannot be steered.`)
        if (!promptStarted) {
          prePromptSteers.push({ message: text, source: source ?? 'main_agent' })
          onSteerConsumed?.()
          return
        }
        await session.steer(formatAgentSteerPayload(text, source))
      }
    })
    let toolCalls = 0
    let sawToolEvent = false
    let successfulTool = false
    let cancelled = false
    let timedOut = false
    let softWrapUpSent = false
    const triggerSoftWrapUp = (): void => {
      if (softWrapUpSent || cancelled || timedOut || !promptStarted || !session.steer) return
      softWrapUpSent = true
      void Promise.resolve(
        session.steer(formatAgentSteerPayload(AUDIT_SOFT_WRAP_UP_MESSAGE, 'main_agent'))
      ).catch(() => undefined)
    }
    const openSteps = new Map<string, { toolName: string; createdAt?: string }>()
    const unresolvedBlock = (): PlanCapabilityBlock | undefined =>
      session.getUnresolvedPlanHostBlock?.()
    const sessionEvents = createSessionEventForwarder(onSessionEvent, deltaCoalesceMs, now)

    const unsubscribe = session.subscribe((event) => {
      sessionEvents.push(event)
      if (isPhiEventType(event, 'message_end')) {
        usage.assistantMessage(event.message)
        if (isConsumedSteeringMessage(event.message)) onSteerConsumed?.()
        return
      }
      if (isPhiEventType(event, 'tool_execution_start')) {
        toolCalls += 1
        if (softWrapUpToolCalls !== undefined && toolCalls >= softWrapUpToolCalls) {
          triggerSoftWrapUp()
        }
        const toolName = String(event.toolName ?? 'tool')
        const id = eventToolCallId(event, `${toolName}-${toolCalls}`)
        const createdAt = eventString(event.createdAt) ?? now()
        openSteps.set(id, { toolName, createdAt })
        usage.toolStarted(id, toolName, event.args)
        if (onToolStep) {
          onToolStep({
            id,
            toolName,
            status: 'running',
            args: event.args,
            ...optionalCreatedAt(createdAt)
          })
        } else {
          onProgress?.(describeToolStart(toolName, event.args))
        }
        return
      }

      if (isPhiEventType(event, 'tool_execution_update')) {
        sawToolEvent = true
        const toolName = String(event.toolName ?? 'tool')
        const id = eventToolCallId(event, `${toolName}-${toolCalls}`)
        const output = extractToolText(event.partialResult)
        if (!output || !onToolStep) return
        onToolStep({
          id,
          toolName,
          status: 'running',
          output,
          ...optionalCreatedAt(openSteps.get(id)?.createdAt)
        })
        return
      }

      if (isPhiEventType(event, 'tool_execution_end')) {
        const toolName = String(event.toolName ?? 'tool')
        const id = eventToolCallId(event, `${toolName}-${toolCalls}`)
        const output = extractToolText(event.result)
        const isError = event.isError === true
        sawToolEvent = true
        if (!isError) successfulTool = true
        const createdAt = openSteps.get(id)?.createdAt
        openSteps.delete(id)
        const completedAt = eventString(event.createdAt) ?? now()
        usage.toolEnded(id, {
          resultChars: output.length,
          isError,
          ...(isError ? { errorText: errorTextFromToolResult(event.result) || output } : {})
        })
        onToolStep?.({
          id,
          toolName,
          status: isError ? 'error' : 'done',
          output,
          ...(isError ? { error: errorTextFromToolResult(event.result) || output } : {}),
          ...optionalCreatedAt(createdAt),
          ...(completedAt ? { completedAt } : {})
        })
      }
    })

    const stop = (): void => {
      cancelSessionAsyncJobs(session, 'Agent run cancelled')
      void Promise.resolve(session.abort()).catch(() => undefined)
    }
    const onAbort = (): void => {
      cancelled = true
      stop()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      timeoutController.abort()
      stop()
    }, timeoutMs)
    const softWrapUpTimer =
      softWrapUpMs !== undefined && softWrapUpMs > 0
        ? setTimeout(triggerSoftWrapUp, softWrapUpMs)
        : undefined
    softWrapUpTimer?.unref?.()

    let status: AgentRunStatus = 'failed'
    let reportText = ''
    try {
      // Control/subscription hooks can synchronously cancel before the listener is attached.
      if (signal?.aborted && !cancelled) onAbort()
      if (cancelled) throw new AgentCancelledError(deps.agent)
      const prompt = async (text: string, options?: { images: AgentImage[] }): Promise<string> => {
        sessionSignal.throwIfAborted()
        promptStarted = true
        await session.prompt(text, options)
        sessionSignal.throwIfAborted()
        const block = unresolvedBlock()
        if (block) throw new PlanHostBlockedError(block.reason)
        const message = session.getLastAssistantMessage()
        if (message?.stopReason === 'error') {
          throw buildAssistantModelError(message)
        }
        return extractAssistantText(message)
      }
      const initialTask =
        prePromptSteers.length > 0
          ? `${task}\n\n${prePromptSteers.map((entry) => formatAgentSteerPayload(entry.message, entry.source)).join('\n\n')}`
          : task
      reportText = await prompt(initialTask, images?.length ? { images } : undefined)
      if (researchQuestion && deps.cwd) {
        reportText = await checkScientificCompletion({
          cwd: deps.cwd,
          question: researchQuestion,
          text: reportText,
          signal: sessionSignal,
          toolActivity: () => toolCalls > 0 || sawToolEvent,
          successfulTool: () => successfulTool,
          correct: prompt
        })
        sessionSignal.throwIfAborted()
      } else if (!reportText.trim() && (toolCalls > 0 || sawToolEvent)) {
        // Recover when a specialist completed tool calls (e.g. wrote analysis files)
        // but ended its turn without emitting final report text.
        reportText = await prompt(
          'Your previous turn produced no final report text after running tools. ' +
            'Do not rerun completed work or modify files; write your final report now ' +
            'summarizing the completed work and exact paths of any files created or modified, ' +
            'starting with the required <phi_agent_result>...</phi_agent_result> block if requested.'
        )
        sessionSignal.throwIfAborted()
      }
      status = 'completed'
      const drift = (() => {
        try {
          return session.getAuditWorkspaceDrift?.()
        } catch {
          return undefined
        }
      })()
      if (drift?.drifted) {
        const sample = [...drift.added, ...drift.modified, ...drift.removed].slice(0, 5)
        const truncatedSuffix = drift.truncated ? ', truncated=true' : ''
        const sampleSuffix = sample.length > 0 ? `: ${sample.join(', ')}` : ''
        const warning =
          `[Audit Boundary Warning] Unexpected project workspace changes were detected during ${deps.agent} ` +
          `(added=${drift.added.length}, modified=${drift.modified.length}, removed=${drift.removed.length}${truncatedSuffix})${sampleSuffix}.`
        reportText = reportText ? `${reportText}\n\n${warning}` : warning
      }
      return { text: reportText, toolCalls }
    } catch (error) {
      if (cancelled) {
        status = 'cancelled'
        throw new AgentCancelledError(deps.agent)
      }
      if (timedOut) {
        status = 'timeout'
        throw new AgentTimeoutError(deps.agent, timeoutMs)
      }
      const block = unresolvedBlock()
      if (block) throw new PlanHostBlockedError(block.reason)
      throw error
    } finally {
      clearTimeout(timer)
      if (softWrapUpTimer !== undefined) clearTimeout(softWrapUpTimer)
      signal?.removeEventListener('abort', onAbort)
      unsubscribe()
      sessionEvents.dispose()
      if (openSteps.size > 0 && onToolStep) {
        const closedAt = now()
        const closedStatus: AgentToolStepStatus = status === 'completed' ? 'done' : 'error'
        const closedError =
          status !== 'completed'
            ? cancelled
              ? 'Cancelled'
              : timedOut
                ? 'Timed out'
                : 'Interrupted'
            : undefined
        for (const [id, entry] of openSteps) {
          try {
            onToolStep({
              id,
              toolName: entry.toolName,
              status: closedStatus,
              ...(closedError ? { error: closedError } : {}),
              ...optionalCreatedAt(entry.createdAt),
              ...(closedAt ? { completedAt: closedAt } : {})
            })
          } catch {
            // Synthetically closing open steps must not skip cleanup or mask run errors.
          }
        }
      }
      openSteps.clear()
      try {
        deps.onUsage?.(usage.finish(status, reportText))
      } catch {
        // Recording usage must not change how the run ends.
      }
      await Promise.resolve(session.dispose()).catch(() => undefined)
    }
  }
}
