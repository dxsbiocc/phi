import {
  KERNEL_EVENT_APPROVAL_REQUESTED,
  KERNEL_EVENT_SESSION_EVENT,
  KERNEL_EVENT_SESSION_STATE,
  STREAMING_WIRE_VERSION,
  StreamingWireEncoder,
  type JsonValue
} from '../../shared/kernel-protocol'
import { toJsonSafe } from '../../main/agent/engine/in-process/common'
import { setWorkerOutbound, type WorkerOutbound } from '../../main/agent/engine/in-process/ipc'
import type { KernelProtocolCore } from '../protocol'
import type { PersistentSession } from '../sessions'
import { pauseAfterJournalCommit } from '../test-pause'

type BindWorkerOutboundOptions = {
  agentDir: string
  core: KernelProtocolCore
  activeRunId(sessionId: string): string | undefined
  persistentSession(sessionId: string): PersistentSession | undefined
  projectSessionState(
    sessionId: string,
    value: unknown,
    activeRunId?: string,
    lastRun?: PersistentSession['manifest']['lastRun']
  ): JsonValue
  diagnoseDroppedEvent(name: string, reason: string): void
  rejectAuthPrompt(requestId: string): void
  registerSessionCleanup?: (clearSession: (sessionId: string) => void) => void
}

function maybePauseAfterWriteResult(
  options: BindWorkerOutboundOptions,
  sessionId: string,
  payload: unknown
): void {
  if (
    !isRecord(payload) ||
    payload.type !== 'message_end' ||
    !isRecord(payload.message) ||
    payload.message.role !== 'toolResult' ||
    payload.message.toolName !== 'write' ||
    typeof payload.message.toolCallId !== 'string'
  ) {
    return
  }
  const persistent = options.persistentSession(sessionId)
  if (!persistent) return
  pauseAfterJournalCommit('c', options.agentDir, persistent.journalPath, payload.message.toolCallId)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hostRequestError(error: unknown): Error {
  if (!isRecord(error) || typeof error.message !== 'string') {
    return error instanceof Error ? error : new Error(String(error))
  }
  return Object.assign(new Error(error.message), {
    ...(typeof error.code === 'string' ? { code: error.code } : {}),
    ...(error.detail === undefined ? {} : { detail: error.detail })
  })
}

function emitSessionState(
  options: BindWorkerOutboundOptions,
  sessionId: string | undefined,
  runId: string | undefined,
  payload: unknown
): void {
  if (!sessionId) {
    options.diagnoseDroppedEvent('sessionState', 'missing sessionId')
    return
  }
  options.core.emitEvent(
    KERNEL_EVENT_SESSION_STATE,
    options.projectSessionState(
      sessionId,
      payload,
      runId,
      options.persistentSession(sessionId)?.manifest.lastRun
    ),
    { sessionId, runId }
  )
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function approvalPolicyFields(payload: Record<string, unknown>): {
  readonly policyVersion?: number
  readonly policyReason?: string
} {
  const version = payload.policyVersion
  const policyVersion =
    typeof version === 'number' && Number.isInteger(version) && version >= 1 ? version : undefined
  const policyReason = nonEmptyString(payload.policyReason)
  return {
    ...(policyVersion !== undefined ? { policyVersion } : {}),
    ...(policyReason ? { policyReason } : {})
  }
}

function emitApproval(
  options: BindWorkerOutboundOptions,
  sessionId: string | undefined,
  runId: string | undefined,
  payload: unknown
): void {
  if (!sessionId) throw new Error('toolApproval event omitted sessionId')
  if (!isRecord(payload)) throw new Error('toolApproval event payload is invalid')
  const approvalId = nonEmptyString(payload.requestId)
  if (!approvalId) throw new Error('toolApproval event omitted requestId')
  const agentRunId = nonEmptyString(payload.agentRunId)
  const outsideProject = nonEmptyString(payload.outsideProject)
  const toolCallId = nonEmptyString(payload.toolCallId) ?? approvalId
  // A child agent run owns its approval lifecycle. Binding the frame to the parent
  // prompt's active run makes a normal parent completion cancel the child's pending
  // approval (recordTerminalRun -> cancelRunInteractions).
  const approvalRunId = agentRunId ?? runId
  options.core.emitEvent(
    KERNEL_EVENT_APPROVAL_REQUESTED,
    {
      approvalId,
      toolCallId,
      toolName: nonEmptyString(payload.toolName) ?? '',
      input: (isRecord(payload.input) ? payload.input : {}) as JsonValue,
      ...(agentRunId ? { agentRunId } : {}),
      ...(outsideProject ? { outsideProject } : {}),
      ...approvalPolicyFields(payload)
    },
    { sessionId, ...(approvalRunId ? { runId: approvalRunId } : {}) }
  )
}

function encodeSessionEventPayload(
  encoders: Map<string, StreamingWireEncoder>,
  sessionId: string | undefined,
  payload: unknown
): JsonValue {
  const wireInput = payload as JsonValue
  if (!sessionId) return wireInput
  let encoder = encoders.get(sessionId)
  if (!encoder) {
    encoder = new StreamingWireEncoder()
    encoders.set(sessionId, encoder)
  }
  const encoded = encoder.encode(wireInput)
  if (isRecord(payload) && (payload.type === 'turn_end' || payload.type === 'agent_end')) {
    encoders.delete(sessionId)
  }
  return encoded
}

const PRIMITIVE_ONLY_COMPACT_AME_TYPES = new Set([
  'text_start',
  'thinking_start',
  'text_delta',
  'thinking_delta',
  'text_end',
  'thinking_end',
  'toolcall_start',
  'toolcall_delta',
  'done'
])

function isAlreadyJsonSafeCompactWireEvent(value: unknown): value is JsonValue {
  if (!isRecord(value) || value.streamingWire !== STREAMING_WIRE_VERSION) return false
  const ame = value.assistantMessageEvent
  return (
    isRecord(ame) && typeof ame.type === 'string' && PRIMITIVE_ONLY_COMPACT_AME_TYPES.has(ame.type)
  )
}

function routeEvent(
  options: BindWorkerOutboundOptions,
  streamingEncoders: Map<string, StreamingWireEncoder>,
  name: string,
  payload: unknown,
  extra: Record<string, unknown>
): void {
  const sessionId =
    isRecord(extra) && typeof extra.sessionId === 'string' ? extra.sessionId : undefined
  const runId = sessionId ? options.activeRunId(sessionId) : undefined
  switch (name) {
    case 'sessionEvent': {
      if (sessionId) maybePauseAfterWriteResult(options, sessionId, payload)
      // Compact streaming updates BEFORE toJsonSafe so O(n) deltas never serialize O(n^2) partials.
      const compacted = encodeSessionEventPayload(streamingEncoders, sessionId, payload)
      const safePayload = isAlreadyJsonSafeCompactWireEvent(compacted)
        ? compacted
        : (toJsonSafe(compacted) as JsonValue)
      options.core.emitEvent(KERNEL_EVENT_SESSION_EVENT, safePayload, {
        sessionId,
        runId
      })
      return
    }
    case 'sessionState':
      emitSessionState(options, sessionId, runId, toJsonSafe(payload))
      return
    case 'toolApproval':
      emitApproval(options, sessionId, runId, toJsonSafe(payload))
      return
    case 'authPrompt': {
      const safeExtra = toJsonSafe(extra)
      const extraRecord = isRecord(safeExtra) ? safeExtra : {}
      const requestId =
        typeof extraRecord.requestId === 'string' ? extraRecord.requestId : undefined
      if (requestId) options.rejectAuthPrompt(requestId)
      options.diagnoseDroppedEvent(name, 'authentication prompt unavailable in kernel v1')
      return
    }
    default:
      options.diagnoseDroppedEvent(name, 'notification is not exposed by kernel v1')
  }
}

export function bindWorkerOutbound(options: BindWorkerOutboundOptions): () => void {
  const streamingEncoders = new Map<string, StreamingWireEncoder>()
  options.registerSessionCleanup?.((sessionId) => {
    streamingEncoders.delete(sessionId)
  })
  const outbound: WorkerOutbound = {
    send() {
      throw new Error('Raw legacy worker frames are unavailable on the kernel protocol')
    },
    event: (name, payload, extra) => routeEvent(options, streamingEncoders, name, payload, extra),
    hostRequest(method, params, context, onProgress) {
      const safeParams = toJsonSafe(params)
      const safeContext = context ? (toJsonSafe(context) as typeof context) : undefined
      const record = isRecord(safeParams) ? safeParams : {}
      const sessionId =
        safeContext?.originSessionId ??
        (typeof record.runtimeSessionId === 'string'
          ? record.runtimeSessionId
          : typeof record.originSessionId === 'string'
            ? record.originSessionId
            : typeof record.sessionId === 'string'
              ? record.sessionId
              : undefined)
      // A host-origin plan step (or a background run that outlived its prompt) has no
      // active prompt run, so fall back to the child's own run id as the run binding.
      // Children of a live prompt keep that prompt's binding for approvals and cancellation.
      const runId =
        (sessionId ? options.activeRunId(sessionId) : undefined) ?? safeContext?.agentRunId
      return options.core
        .requestHost(
          method,
          safeParams as JsonValue,
          {
            ...(sessionId ? { sessionId } : {}),
            ...(runId ? { runId } : {}),
            ...(safeContext?.agentRunId ? { agentRunId: safeContext.agentRunId } : {})
          },
          onProgress as ((progress: JsonValue) => void) | undefined
        )
        .catch((error: unknown) => Promise.reject(hostRequestError(error)))
    }
  }
  // Pass through raw payloads in ipc.ts so sessionEvent compaction runs before toJsonSafe.
  setWorkerOutbound(outbound, { toJsonSafe: (value) => value })
  return () => {
    streamingEncoders.clear()
    setWorkerOutbound(undefined)
  }
}
