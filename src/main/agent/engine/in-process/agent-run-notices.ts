import { AGENT_RUN_HOST_METHODS } from '../../agents/run-host'
import {
  agentRunDisplayName,
  type AgentRunRegistry,
  type AgentRunSnapshot
} from '../../agents/registry'
import { createSessionEventForwarder, DEFAULT_DELTA_COALESCE_MS } from '../../agents/runner'
import type { PhiAgentEvent } from '../types'
import { isRecord } from '../../../../shared/guards'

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
  queue: Promise<void>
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

function textFromContent(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (!isRecord(part)) return ''
        if (part.type === 'text' && typeof part.text === 'string') return part.text
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  if (!isRecord(value)) return ''
  if (Array.isArray(value.content)) {
    const content = textFromContent(value.content)
    if (content) return content
  }
  if (typeof value.output === 'string') return value.output
  if (typeof value.text === 'string') return value.text
  return ''
}

function resultText(value: unknown): string {
  const direct = textFromContent(value)
  if (direct) return direct
  if (!isRecord(value) || !isRecord(value.details)) return ''
  const data = value.details.data
  if (typeof data === 'string') return data
  if (data === undefined) return ''
  try {
    return JSON.stringify(data, null, 2) ?? ''
  } catch {
    return String(data)
  }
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

function enqueueHostRequest(
  state: NativeTaskState,
  requestHost: HostRequester,
  method: string,
  params: Record<string, unknown>
): void {
  state.queue = state.queue
    .then(() => requestHost(method, params))
    .then(() => undefined)
    .catch(() => undefined)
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

  constructor(private readonly options: NativeTaskNoticeOptions) {}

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
        stepStarts: new Map(),
        queue: Promise.resolve()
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
    enqueueHostRequest(state, this.options.requestHost, AGENT_RUN_HOST_METHODS.transcriptEvent, {
      originSessionId: this.options.sessionId,
      childRunKey: nativeTaskChildRunKey(state.id),
      runId: state.id,
      event
    })
  }

  sendStep(state: NativeTaskState, step: NativeTaskStep): void {
    if (!state.started) {
      state.pendingSteps.push(step)
      return
    }
    enqueueHostRequest(state, this.options.requestHost, AGENT_RUN_HOST_METHODS.nativeTaskStep, {
      ...commonNativeTaskParams(this.options.sessionId, state),
      step
    })
  }

  start(state: NativeTaskState): void {
    if (state.started || !state.task || !state.parentToolCallId) return
    state.started = true
    const common = commonNativeTaskParams(this.options.sessionId, state)
    enqueueHostRequest(state, this.options.requestHost, AGENT_RUN_HOST_METHODS.nativeTaskStarted, {
      ...common,
      task: state.task,
      parentToolCallId: state.parentToolCallId
    })
    if (state.detached) {
      enqueueHostRequest(
        state,
        this.options.requestHost,
        AGENT_RUN_HOST_METHODS.nativeTaskBackground,
        common
      )
    }
    enqueueHostRequest(state, this.options.requestHost, AGENT_RUN_HOST_METHODS.transcriptStart, {
      originSessionId: this.options.sessionId,
      childRunKey: nativeTaskChildRunKey(state.id),
      runId: state.id,
      task: state.task
    })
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
    enqueueHostRequest(
      state,
      this.options.requestHost,
      AGENT_RUN_HOST_METHODS.nativeTaskFinished,
      completionParams
    )
    enqueueHostRequest(state, this.options.requestHost, AGENT_RUN_HOST_METHODS.transcriptFinish, {
      originSessionId: this.options.sessionId,
      childRunKey: nativeTaskChildRunKey(state.id),
      runId: state.id,
      state: endState,
      ...(typeof completionParams.error === 'string' ? { error: completionParams.error } : {}),
      ...(typeof completionParams.durationMs === 'number'
        ? { durationMs: completionParams.durationMs }
        : {})
    })
    void state.queue.finally(() => this.states.delete(id))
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

export function subscribeToAgentRunNotices(options: {
  registry: AgentRunRegistry
  sessionId: string
  requestHost: HostRequester
}): () => void {
  const queues = new Map<string, Promise<void>>()
  const transcriptQueues = new Map<string, Promise<void>>()

  const enqueueIn = (
    map: Map<string, Promise<void>>,
    runId: string,
    send: () => Promise<unknown>
  ): void => {
    const invoke = (): Promise<unknown> => {
      try {
        return Promise.resolve(send())
      } catch (error) {
        return Promise.reject(error)
      }
    }
    const previous = map.get(runId)
    const release = (): void => {
      if (map.get(runId) === next) map.delete(runId)
    }
    const next = (previous ? previous.then(invoke) : invoke()).then(release, release)
    map.set(runId, next)
  }

  const enqueue = (runId: string, send: () => Promise<unknown>): void =>
    enqueueIn(queues, runId, send)
  const enqueueTranscript = (runId: string, send: () => Promise<unknown>): void =>
    enqueueIn(transcriptQueues, runId, send)

  const unsubscribe = options.registry.subscribe({
    onStart: (run, task) => {
      enqueueTranscript(run.id, () =>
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
      enqueueTranscript(run.id, () =>
        options.requestHost(AGENT_RUN_HOST_METHODS.transcriptEvent, {
          originSessionId: options.sessionId,
          childRunKey: childRunKeyFor(run),
          runId: run.id,
          event
        })
      )
    },
    onFinish: (run) => {
      const durationMs =
        typeof run.completedAt === 'number' && typeof run.startedAt === 'number'
          ? Math.max(0, run.completedAt - run.startedAt)
          : undefined
      enqueueTranscript(run.id, () =>
        options.requestHost(AGENT_RUN_HOST_METHODS.transcriptFinish, {
          originSessionId: options.sessionId,
          childRunKey: childRunKeyFor(run),
          runId: run.id,
          state: run.state,
          ...(run.error ? { error: run.error.slice(0, 64 * 1024) } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(typeof run.completedAt === 'number'
            ? { createdAt: new Date(run.completedAt).toISOString() }
            : {})
        })
      )
      if (!run.background) return
      enqueue(run.id, () =>
        options.requestHost(AGENT_RUN_HOST_METHODS.finished, {
          originSessionId: options.sessionId,
          run
        })
      )
    },
    onStep: (run, step) => {
      if (!run.background || isHostRun(run)) return
      const displayName = run.displayName ? agentRunDisplayName(run).trim().slice(0, 512) : ''
      enqueue(run.id, () =>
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
      enqueue(run.id, () =>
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
      enqueueTranscript(run.id, () =>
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
    transcriptQueues.clear()
  }
}
