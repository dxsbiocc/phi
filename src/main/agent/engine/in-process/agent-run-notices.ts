import { AGENT_RUN_HOST_METHODS } from '../../agents/run-host'
import {
  agentRunDisplayName,
  type AgentRunRegistry,
  type AgentRunSnapshot
} from '../../agents/registry'
import { createSessionEventForwarder, DEFAULT_DELTA_COALESCE_MS } from '../../agents/runner'
import type { PhiAgentEvent } from '../types'
import { isRecord } from '../../../../shared/guards'
import {
  extractToolOutputText as resultText,
  textFromToolContentParts as textFromContent
} from './tool-result-text'

type HostRequester = (method: string, params: unknown) => Promise<unknown>

type EventBusLike = {
  on(channel: string, listener: (value: unknown) => void): () => void
}

type NativeTaskStep = {
  id: string
  toolName: string
  status: 'running' | 'done' | 'error'
  args?: unknown
  output?: string
  error?: string
  createdAt?: string
  completedAt?: string
  durationMs?: number
}

type NativeTaskState = {
  id: string
  agent?: string
  task?: string
  parentToolCallId?: string
  detached?: boolean
  started: boolean
  pendingSteps: NativeTaskStep[]
  pendingTranscriptEvents: PhiAgentEvent[]
  transcriptForwarder: ReturnType<typeof createSessionEventForwarder>
  stepStarts: Map<string, string>
  latestProgress?: Record<string, unknown>
  report?: string
  error?: string
}

function nativeTaskChildRunKey(id: string): string {
  return `native-task:${id}`
}

const TASK_SUBAGENT_EVENT_CHANNEL = 'task:subagent:event'
const TASK_SUBAGENT_LIFECYCLE_CHANNEL = 'task:subagent:lifecycle'
const TASK_SUBAGENT_PROGRESS_CHANNEL = 'task:subagent:progress'

function stringField(value: Record<string, unknown>, key: string): string | undefined {
  const field = value[key]
  return typeof field === 'string' && field ? field : undefined
}

function finiteNumberField(
  value: Record<string, unknown> | undefined,
  key: string
): number | undefined {
  const field = value?.[key]
  return typeof field === 'number' && Number.isFinite(field) && field >= 0 ? field : undefined
}

function yieldTextFromAssistant(message: Record<string, unknown>): string {
  if (!Array.isArray(message.content)) return ''
  const text = textFromContent(message.content)
  let yielded = ''
  for (const part of message.content) {
    if (!isRecord(part) || part.type !== 'toolCall' || part.name !== 'yield') continue
    const args = isRecord(part.arguments) ? part.arguments : undefined
    const data = args?.data
    if (typeof data === 'string') yielded = data
    else if (data !== undefined) {
      try {
        yielded = JSON.stringify(data, null, 2) ?? ''
      } catch {
        yielded = String(data)
      }
    }
  }
  return yielded || text
}

function elapsedMs(startedAt: string | undefined, completedAt: string): number | undefined {
  if (!startedAt) return undefined
  const start = Date.parse(startedAt)
  const end = Date.parse(completedAt)
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : undefined
}

const MAX_TRANSCRIPT_BATCH_EVENTS = 64
const MAX_TRANSCRIPT_BATCH_BYTES = 256 * 1024

type CoalesceableDeltaInfo = {
  deltaType: 'thinking_delta' | 'text_delta'
  contentIndex: number | undefined
  delta: string
}

function coalesceableDeltaInfo(event: PhiAgentEvent): CoalesceableDeltaInfo | null {
  if (event.type !== 'message_update' || !isRecord(event.message)) return null
  if (event.message.role !== 'assistant') return null
  const ame = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : undefined
  if (!ame) return null
  if (ame.type !== 'thinking_delta' && ame.type !== 'text_delta') return null
  if (typeof ame.delta !== 'string') return null
  const contentIndex =
    typeof ame.contentIndex === 'number' && Number.isFinite(ame.contentIndex)
      ? ame.contentIndex
      : undefined
  return { deltaType: ame.type, contentIndex, delta: ame.delta }
}

function compactTranscriptDeltaEvent(
  event: PhiAgentEvent,
  deltaType: 'thinking_delta' | 'text_delta',
  contentIndex: number | undefined,
  delta: string
): PhiAgentEvent {
  return {
    type: 'message_update',
    ...(typeof event.createdAt === 'string' ? { createdAt: event.createdAt } : {}),
    message: { role: 'assistant', content: [] },
    assistantMessageEvent: {
      type: deltaType,
      ...(contentIndex !== undefined ? { contentIndex } : {}),
      delta
    }
  } as unknown as PhiAgentEvent
}

function pushCoalescedTranscriptEvent(buffer: PhiAgentEvent[], event: PhiAgentEvent): void {
  const nextInfo = coalesceableDeltaInfo(event)
  if (nextInfo) {
    if (buffer.length > 0) {
      const previous = buffer[buffer.length - 1]
      const prevInfo = coalesceableDeltaInfo(previous)
      if (
        prevInfo &&
        prevInfo.deltaType === nextInfo.deltaType &&
        prevInfo.contentIndex === nextInfo.contentIndex
      ) {
        buffer[buffer.length - 1] = compactTranscriptDeltaEvent(
          event,
          nextInfo.deltaType,
          nextInfo.contentIndex,
          prevInfo.delta + nextInfo.delta
        )
        return
      }
    }
    buffer.push(
      compactTranscriptDeltaEvent(event, nextInfo.deltaType, nextInfo.contentIndex, nextInfo.delta)
    )
    return
  }
  buffer.push(event)
}

function approxEventBytes(event: PhiAgentEvent): number {
  const delta = coalesceableDeltaInfo(event)
  if (delta) {
    return Buffer.byteLength(delta.delta, 'utf8') + 220
  }
  try {
    return Buffer.byteLength(JSON.stringify(event), 'utf8')
  } catch {
    return 1024
  }
}

function takeTranscriptEventBatch(buffer: PhiAgentEvent[]): PhiAgentEvent[] {
  const batch: PhiAgentEvent[] = []
  let bytes = 0
  while (buffer.length > 0 && batch.length < MAX_TRANSCRIPT_BATCH_EVENTS) {
    const candidate = buffer[0]
    const size = approxEventBytes(candidate)
    if (batch.length > 0 && bytes + size > MAX_TRANSCRIPT_BATCH_BYTES) break
    batch.push(buffer.shift()!)
    bytes += size
  }
  return batch
}

function buildTranscriptEventParams(
  sessionId: string,
  childRunKey: string,
  runId: string,
  batch: PhiAgentEvent[]
): Record<string, unknown> {
  if (batch.length === 1) {
    return {
      originSessionId: sessionId,
      childRunKey,
      runId,
      event: batch[0]
    }
  }
  return {
    originSessionId: sessionId,
    childRunKey,
    runId,
    events: batch
  }
}

function isBatchSchemaRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /invalid[_\s-]*params|missing required parameter:\s*event\b|unrecognized key/i.test(
    message
  )
}

type TranscriptQueueOp =
  | { kind: 'events'; childRunKey: string; events: PhiAgentEvent[] }
  | { kind: 'rpc'; send: () => Promise<unknown>; resolve: () => void }

/**
 * Per-run barrier-aware FIFO transcript queue:
 * - Consecutive transcript events coalesce deltas and flush in adaptive batches while an RPC is in flight.
 * - Control barriers (`transcriptStart`, `steered`, `transcriptFinish`, etc.) never reorder across event segments.
 * - Falls back to single-event delivery if an older host rejects the batched `events` field.
 */
class TranscriptNoticeQueue {
  private readonly ops = new Map<string, TranscriptQueueOp[]>()
  private readonly pumping = new Set<string>()
  private batchRejectedByHost = false
  private disposed = false

  constructor(
    private readonly sessionId: string,
    private readonly requestHost: HostRequester
  ) {}

  enqueueEvent(runId: string, childRunKey: string, event: PhiAgentEvent): void {
    if (this.disposed) return
    let queue = this.ops.get(runId)
    if (!queue) {
      queue = []
      this.ops.set(runId, queue)
    }
    const tail = queue[queue.length - 1]
    if (tail && tail.kind === 'events' && tail.childRunKey === childRunKey) {
      pushCoalescedTranscriptEvent(tail.events, event)
    } else {
      queue.push({ kind: 'events', childRunKey, events: [event] })
    }
    this.pump(runId)
  }

  enqueueRpc(runId: string, send: () => Promise<unknown>): Promise<void> {
    if (this.disposed) return Promise.resolve()
    let queue = this.ops.get(runId)
    if (!queue) {
      queue = []
      this.ops.set(runId, queue)
    }
    const promise = new Promise<void>((resolve) => {
      queue.push({ kind: 'rpc', send, resolve })
    })
    this.pump(runId)
    return promise
  }

  clear(): void {
    this.disposed = true
    for (const queue of this.ops.values()) {
      for (const op of queue) {
        if (op.kind === 'rpc') op.resolve()
      }
    }
    this.ops.clear()
    this.pumping.clear()
  }

  private pump(runId: string): void {
    if (this.disposed || this.pumping.has(runId)) return
    this.pumping.add(runId)
    void this.runPump(runId)
  }

  private async runPump(runId: string): Promise<void> {
    try {
      while (!this.disposed) {
        const drained = await this.drainNextRunOp(runId)
        if (!drained) return
      }
    } finally {
      this.pumping.delete(runId)
      if (!this.disposed) {
        const remaining = this.ops.get(runId)
        if (remaining && remaining.length > 0) this.pump(runId)
      }
    }
  }

  private async drainNextRunOp(runId: string): Promise<boolean> {
    const queue = this.ops.get(runId)
    const head = queue?.[0]
    if (!queue || !head) {
      this.ops.delete(runId)
      return false
    }
    if (head.kind === 'rpc') {
      queue.shift()
      if (queue.length === 0) this.ops.delete(runId)
      try {
        await Promise.resolve(head.send())
      } catch {
        // Best-effort notice forwarding; keep draining subsequent ops.
      } finally {
        head.resolve()
      }
      return true
    }
    const batch = this.batchRejectedByHost
      ? [head.events.shift()!]
      : takeTranscriptEventBatch(head.events)
    if (head.events.length === 0) {
      queue.shift()
      if (queue.length === 0) this.ops.delete(runId)
    }
    await this.sendEventBatch(runId, head.childRunKey, batch)
    return true
  }

  private async sendEventBatch(
    runId: string,
    childRunKey: string,
    batch: PhiAgentEvent[]
  ): Promise<void> {
    try {
      await this.requestHost(
        AGENT_RUN_HOST_METHODS.transcriptEvent,
        buildTranscriptEventParams(this.sessionId, childRunKey, runId, batch)
      )
    } catch (error) {
      if (batch.length > 1 && isBatchSchemaRejection(error)) {
        this.batchRejectedByHost = true
        await this.sendEventsIndividually(runId, childRunKey, batch)
      }
    }
  }

  private async sendEventsIndividually(
    runId: string,
    childRunKey: string,
    batch: readonly PhiAgentEvent[]
  ): Promise<void> {
    for (const event of batch) {
      if (this.disposed) return
      try {
        await this.requestHost(
          AGENT_RUN_HOST_METHODS.transcriptEvent,
          buildTranscriptEventParams(this.sessionId, childRunKey, runId, [event])
        )
      } catch {
        // Best-effort fallback delivery.
      }
    }
  }
}

function commonNativeTaskParams(
  sessionId: string,
  state: NativeTaskState
): Record<string, unknown> {
  return {
    originSessionId: sessionId,
    nativeTaskId: state.id,
    agent: state.agent ?? 'task'
  }
}

function projectNativeTaskStep(
  state: NativeTaskState,
  event: Record<string, unknown>
): NativeTaskStep | undefined {
  const toolCallId = stringField(event, 'toolCallId')
  const toolName = stringField(event, 'toolName')
  if (!toolCallId || !toolName) return undefined
  const now = new Date().toISOString()
  if (event.type === 'tool_execution_start') {
    state.stepStarts.set(toolCallId, now)
    return {
      id: toolCallId,
      toolName,
      status: 'running',
      ...(event.args !== undefined ? { args: event.args } : {}),
      createdAt: now
    }
  }
  if (event.type !== 'tool_execution_end') return undefined
  const createdAt = state.stepStarts.get(toolCallId)
  state.stepStarts.delete(toolCallId)
  const output = resultText(event.result)
  if (toolName === 'yield' && output) state.report = output
  const isError = event.isError === true
  return {
    id: toolCallId,
    toolName,
    status: isError ? 'error' : 'done',
    ...(output ? { output } : {}),
    ...(isError && output ? { error: output } : {}),
    ...(createdAt ? { createdAt } : {}),
    completedAt: now,
    ...(elapsedMs(createdAt, now) !== undefined ? { durationMs: elapsedMs(createdAt, now) } : {})
  }
}

type NativeTaskNoticeOptions = {
  eventBus: EventBusLike
  sessionId: string
  requestHost: HostRequester
}

function updateNativeTaskIdentity(state: NativeTaskState, value: Record<string, unknown>): void {
  state.agent = stringField(value, 'agent') ?? state.agent
  state.parentToolCallId = stringField(value, 'parentToolCallId') ?? state.parentToolCallId
  if (typeof value.detached === 'boolean') state.detached = value.detached
}

function nativeTaskEndState(status: unknown): 'done' | 'error' | 'cancelled' | undefined {
  if (status === 'completed') return 'done'
  if (status === 'failed') return 'error'
  if (status === 'aborted') return 'cancelled'
  return undefined
}

function nativeTaskCompletionParams(
  sessionId: string,
  state: NativeTaskState,
  endState: 'done' | 'error' | 'cancelled'
): Record<string, unknown> {
  const progress = state.latestProgress
  const retryFailure = isRecord(progress?.retryFailure) ? progress.retryFailure : undefined
  const recentOutput = Array.isArray(progress?.recentOutput)
    ? progress.recentOutput.filter((item): item is string => typeof item === 'string')
    : []
  const report =
    state.report ?? (recentOutput.length ? [...recentOutput].reverse().join('\n') : undefined)
  const error =
    state.error ??
    (typeof retryFailure?.errorMessage === 'string' ? retryFailure.errorMessage : undefined)
  const durationMs = finiteNumberField(progress, 'durationMs')
  const toolCalls = finiteNumberField(progress, 'toolCount')
  return {
    ...commonNativeTaskParams(sessionId, state),
    state: endState,
    ...(report ? { report } : {}),
    ...(error ? { error } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {})
  }
}

class NativeTaskNoticeProjector {
  private readonly states = new Map<string, NativeTaskState>()
  private readonly noticeQueue: TranscriptNoticeQueue

  constructor(private readonly options: NativeTaskNoticeOptions) {
    this.noticeQueue = new TranscriptNoticeQueue(options.sessionId, options.requestHost)
  }

  stateFor(id: string): NativeTaskState {
    let state = this.states.get(id)
    if (!state) {
      const created: NativeTaskState = {
        id,
        started: false,
        pendingSteps: [],
        pendingTranscriptEvents: [],
        transcriptForwarder: createSessionEventForwarder(
          (event) => this.sendTranscriptEvent(created, event),
          DEFAULT_DELTA_COALESCE_MS,
          () => new Date().toISOString()
        ),
        stepStarts: new Map()
      }
      state = created
      this.states.set(id, state)
    }
    return state
  }

  sendTranscriptEvent(state: NativeTaskState, event: PhiAgentEvent): void {
    if (!state.started) {
      state.pendingTranscriptEvents.push(event)
      return
    }
    this.noticeQueue.enqueueEvent(state.id, nativeTaskChildRunKey(state.id), event)
  }

  sendStep(state: NativeTaskState, step: NativeTaskStep): void {
    if (!state.started) {
      state.pendingSteps.push(step)
      return
    }
    void this.noticeQueue.enqueueRpc(state.id, () =>
      this.options.requestHost(AGENT_RUN_HOST_METHODS.nativeTaskStep, {
        ...commonNativeTaskParams(this.options.sessionId, state),
        step
      })
    )
  }

  start(state: NativeTaskState): void {
    if (state.started || !state.task || !state.parentToolCallId) return
    state.started = true
    const common = commonNativeTaskParams(this.options.sessionId, state)
    void this.noticeQueue.enqueueRpc(state.id, () =>
      this.options.requestHost(AGENT_RUN_HOST_METHODS.nativeTaskStarted, {
        ...common,
        task: state.task,
        parentToolCallId: state.parentToolCallId
      })
    )
    if (state.detached) {
      void this.noticeQueue.enqueueRpc(state.id, () =>
        this.options.requestHost(AGENT_RUN_HOST_METHODS.nativeTaskBackground, common)
      )
    }
    void this.noticeQueue.enqueueRpc(state.id, () =>
      this.options.requestHost(AGENT_RUN_HOST_METHODS.transcriptStart, {
        originSessionId: this.options.sessionId,
        childRunKey: nativeTaskChildRunKey(state.id),
        runId: state.id,
        task: state.task
      })
    )
    for (const event of state.pendingTranscriptEvents.splice(0)) {
      this.sendTranscriptEvent(state, event)
    }
    for (const step of state.pendingSteps.splice(0)) this.sendStep(state, step)
  }

  readonly lifecycle = (value: unknown): void => {
    if (!isRecord(value)) return
    const id = stringField(value, 'id')
    if (!id) return
    const state = this.stateFor(id)
    updateNativeTaskIdentity(state, value)
    if (value.status === 'started') return
    const endState = nativeTaskEndState(value.status)
    if (!endState) return
    if (!state.task) state.task = stringField(value, 'description') ?? 'Native task'
    this.start(state)
    state.transcriptForwarder.dispose()
    const completionParams = nativeTaskCompletionParams(this.options.sessionId, state, endState)
    void this.noticeQueue.enqueueRpc(state.id, () =>
      this.options.requestHost(AGENT_RUN_HOST_METHODS.transcriptFinish, {
        originSessionId: this.options.sessionId,
        childRunKey: nativeTaskChildRunKey(state.id),
        runId: state.id,
        state: endState,
        ...(typeof completionParams.error === 'string' ? { error: completionParams.error } : {}),
        ...(typeof completionParams.durationMs === 'number'
          ? { durationMs: completionParams.durationMs }
          : {})
      })
    )
    const finished = this.noticeQueue.enqueueRpc(state.id, () =>
      this.options.requestHost(AGENT_RUN_HOST_METHODS.nativeTaskFinished, completionParams)
    )
    void finished.finally(() => this.states.delete(id))
  }

  readonly progress = (value: unknown): void => {
    if (!isRecord(value) || !isRecord(value.progress)) return
    const id = stringField(value, 'id') ?? stringField(value.progress, 'id')
    if (!id) return
    const state = this.stateFor(id)
    state.agent = stringField(value, 'agent') ?? stringField(value.progress, 'agent') ?? state.agent
    state.task = stringField(value, 'task') ?? stringField(value.progress, 'task') ?? state.task
    updateNativeTaskIdentity(state, value)
    state.latestProgress = value.progress
    this.start(state)
  }

  readonly event = (value: unknown): void => {
    if (!isRecord(value) || !isRecord(value.event)) return
    const id = stringField(value, 'id')
    if (!id) return
    const state = this.stateFor(id)
    const event = value.event
    if (typeof event.type === 'string' && event.type) {
      state.transcriptForwarder.push(event as PhiAgentEvent)
    }
    const step = projectNativeTaskStep(state, event)
    if (step) this.sendStep(state, step)
    if (event.type !== 'message_end' || !isRecord(event.message)) return
    const message = event.message
    if (message.role !== 'assistant') return
    const report = yieldTextFromAssistant(message)
    if (report) state.report = report
    if (message.stopReason === 'error' && typeof message.errorMessage === 'string') {
      state.error = message.errorMessage
    }
  }

  clear(): void {
    for (const state of this.states.values()) {
      state.transcriptForwarder.dispose()
    }
    this.states.clear()
    this.noticeQueue.clear()
  }
}

/**
 * Projects OMP's native task EventBus feeds into the same durable card events used by Phi
 * specialists. Native children deliberately carry no Phi run-control IDs: the current desktop
 * stop/steer APIs address AgentRunRegistry, not OMP's AgentRegistry.
 */
export function subscribeToNativeTaskRunNotices(options: NativeTaskNoticeOptions): () => void {
  const projector = new NativeTaskNoticeProjector(options)
  const detachLifecycle = options.eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, projector.lifecycle)
  const detachProgress = options.eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, projector.progress)
  const detachEvents = options.eventBus.on(TASK_SUBAGENT_EVENT_CHANNEL, projector.event)

  return () => {
    detachEvents()
    detachProgress()
    detachLifecycle()
    projector.clear()
  }
}

function isHostRun(run: AgentRunSnapshot): boolean {
  return run.origin === 'host'
}

function childRunKeyFor(run: AgentRunSnapshot): string {
  return run.toolCallId ?? run.id
}

function buildSteeredNoticeParams(
  sessionId: string,
  run: AgentRunSnapshot,
  entry: { text: string; source: 'user' | 'main_agent'; createdAt: string }
): Record<string, unknown> {
  return {
    originSessionId: sessionId,
    childRunKey: childRunKeyFor(run),
    runId: run.id,
    ...(run.toolCallId ? { toolCallId: run.toolCallId } : {}),
    source: entry.source,
    text: entry.text.slice(0, 16 * 1024),
    createdAt: entry.createdAt
  }
}

function transcriptErrorText(error: string | undefined): string | undefined {
  if (!error) return undefined
  const trimmed = error.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (
        isRecord(parsed) &&
        parsed.status === 'failed' &&
        typeof parsed.originalQuestion === 'string' &&
        typeof parsed.answer === 'string' &&
        parsed.answer.trim()
      ) {
        return parsed.answer.trim()
      }
    } catch {
      // Not a structured failed research report; preserve raw error text.
    }
  }
  return error
}

export function subscribeToAgentRunNotices(options: {
  registry: AgentRunRegistry
  sessionId: string
  requestHost: HostRequester
}): () => void {
  const queues = new Map<string, Promise<void>>()
  const transcriptQueue = new TranscriptNoticeQueue(options.sessionId, options.requestHost)

  const enqueue = (runId: string, send: () => Promise<unknown>): Promise<void> => {
    const invoke = (): Promise<unknown> => {
      try {
        return Promise.resolve(send())
      } catch (error) {
        return Promise.reject(error)
      }
    }
    const previous = queues.get(runId)
    const release = (): void => {
      if (queues.get(runId) === next) queues.delete(runId)
    }
    const next = (previous ? previous.then(invoke) : invoke()).then(release, release)
    queues.set(runId, next)
    return next
  }

  const unsubscribe = options.registry.subscribe({
    onStart: (run, task) => {
      void transcriptQueue.enqueueRpc(run.id, () =>
        options.requestHost(AGENT_RUN_HOST_METHODS.transcriptStart, {
          originSessionId: options.sessionId,
          childRunKey: childRunKeyFor(run),
          runId: run.id,
          task: task.slice(0, 64 * 1024),
          ...(typeof run.startedAt === 'number'
            ? { createdAt: new Date(run.startedAt).toISOString() }
            : {})
        })
      )
    },
    onSessionEvent: (run, event) => {
      transcriptQueue.enqueueEvent(run.id, childRunKeyFor(run), event)
    },
    onFinish: (run) => {
      const durationMs =
        typeof run.completedAt === 'number' && typeof run.startedAt === 'number'
          ? Math.max(0, run.completedAt - run.startedAt)
          : undefined
      const transcriptError = transcriptErrorText(run.error)
      const transcriptFinished = transcriptQueue.enqueueRpc(run.id, () =>
        options.requestHost(AGENT_RUN_HOST_METHODS.transcriptFinish, {
          originSessionId: options.sessionId,
          childRunKey: childRunKeyFor(run),
          runId: run.id,
          state: run.state,
          ...(transcriptError ? { error: transcriptError.slice(0, 64 * 1024) } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(typeof run.completedAt === 'number'
            ? { createdAt: new Date(run.completedAt).toISOString() }
            : {})
        })
      )
      options.registry.registerFinishBarrier(run.id, transcriptFinished)
      if (!run.background) return
      void enqueue(run.id, async () => {
        await options.registry.awaitFinishBarriers(run.id)
        return options.requestHost(AGENT_RUN_HOST_METHODS.finished, {
          originSessionId: options.sessionId,
          run
        })
      })
    },
    onStep: (run, step) => {
      if (!run.background || isHostRun(run)) return
      const displayName = run.displayName ? agentRunDisplayName(run).trim().slice(0, 512) : ''
      void enqueue(run.id, () =>
        options.requestHost(AGENT_RUN_HOST_METHODS.step, {
          originSessionId: options.sessionId,
          run: {
            id: run.id,
            agent: run.agent,
            ...(displayName ? { displayName } : {}),
            ...(run.toolCallId ? { toolCallId: run.toolCallId } : {})
          },
          step
        })
      )
    },
    onReported: (run) => {
      if (!run.background || isHostRun(run)) return
      void enqueue(run.id, () =>
        options.requestHost(AGENT_RUN_HOST_METHODS.reported, {
          originSessionId: options.sessionId,
          runId: run.id
        })
      )
    },
    onSteered: (run, entry) => {
      // User steers are recorded directly by the desktop IPC path (`recordAgentSteer` in
      // `agent-ipc.ts`) on worker ack, keeping host-agent cards and legacy remote kernels intact
      // without double-writing. Main-agent steers originate in the worker and sync via host RPC.
      if (isHostRun(run) || entry.source !== 'main_agent') return
      void transcriptQueue.enqueueRpc(run.id, () =>
        options.requestHost(
          AGENT_RUN_HOST_METHODS.steered,
          buildSteeredNoticeParams(options.sessionId, run, entry)
        )
      )
    }
  })

  return () => {
    unsubscribe()
    queues.clear()
    transcriptQueue.clear()
  }
}
