import {
  StreamingMessageAccumulator,
  TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
  type JsonValue,
  type KernelEventFrame
} from '../../../shared/kernel-protocol'
import {
  PLAN_RUN_STATUSES,
  PLAN_STEP_STATUSES,
  type PlanRunFinishedEvent,
  type PlanRunState,
  type PlanRunStatus,
  type PlanRunTimelineSnapshot,
  type PlanStepStatus,
  type ResearchPlanPausedEvent
} from '../../../shared/planRunTypes'
import { validatePlanRunState } from '../plan/model/plan-run-state'
import { researchPlanPause } from '../plan/research-plan-pause'
import { writeAppLog } from '../app-logger'
import { phiEventFromWire } from './events'
import type { PhiAgentEvent } from './types'
import {
  approvalFromEvent,
  record,
  stateFromKernel,
  stringValue,
  type SessionBinding
} from './kernel-session-support'

function phiSessionIdForBinding(binding: SessionBinding): string {
  return (
    binding.params.remoteProject?.phiSessionId ??
    binding.params.phiSessionId ??
    binding.logicalSessionId
  )
}

function planRunFinishedEvent(
  state: JsonValue | undefined,
  kernelSessionId: string
): PlanRunFinishedEvent | null {
  if (state === undefined || state === null || typeof state !== 'object' || Array.isArray(state)) {
    return null
  }
  const runId = (state as { id?: unknown }).id
  if (typeof runId !== 'string' || !runId) return null
  const full = state as unknown as PlanRunState
  if (full.sessionId !== kernelSessionId) return null
  // Only normalized, terminal plan state can authorize automatic file presentation.
  const validated = full.spec?.deliverables !== undefined ? validatePlanRunState(state) : full
  return validated ? { type: 'plan_run_finished', runId, state: validated } : null
}

function isPlanRunStatus(value: unknown): value is PlanRunStatus {
  return typeof value === 'string' && (PLAN_RUN_STATUSES as readonly string[]).includes(value)
}

function isPlanStepStatus(value: unknown): value is PlanStepStatus {
  return typeof value === 'string' && (PLAN_STEP_STATUSES as readonly string[]).includes(value)
}

function planRunTimelineSnapshotFromWire(
  value: JsonValue | undefined
): PlanRunTimelineSnapshot | undefined {
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  const raw = value as Record<string, JsonValue>
  const id = stringValue(raw.id)
  if (!id || !isPlanRunStatus(raw.status)) return undefined
  const steps = Array.isArray(raw.steps)
    ? raw.steps.filter(
        (step): step is Record<string, JsonValue> =>
          step !== null &&
          typeof step === 'object' &&
          !Array.isArray(step) &&
          isPlanStepStatus((step as Record<string, JsonValue>).status)
      )
    : []
  return {
    ...(raw as unknown as PlanRunTimelineSnapshot),
    id,
    status: raw.status,
    steps: steps as unknown as PlanRunTimelineSnapshot['steps']
  }
}

function projectPlanRunEvent(
  binding: SessionBinding,
  payload: Record<string, JsonValue>,
  onPlanRunFinished?: (phiSessionId: string, event: PlanRunFinishedEvent) => void,
  onResearchPlanUpdate?: (
    phiSessionId: string,
    runId: string,
    pause?: ResearchPlanPausedEvent,
    snapshot?: PlanRunTimelineSnapshot
  ) => void
): void {
  const { event: planEvent, fullState, deliveryReplay, ...rendererPayload } = payload
  const type = stringValue(planEvent) ?? 'plan_run_updated'
  if (type === 'plan_run_updated' && onResearchPlanUpdate) {
    const snapshot = rendererPayload.state
    const runId =
      snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)
        ? stringValue(snapshot.id)
        : undefined
    if (runId) {
      const full = fullState ? validatePlanRunState(fullState) : null
      onResearchPlanUpdate(
        phiSessionIdForBinding(binding),
        runId,
        full?.id === runId && full.sessionId === binding.kernelSessionId
          ? researchPlanPause(full)
          : undefined,
        planRunTimelineSnapshotFromWire(snapshot)
      )
    }
  }
  if (type === 'plan_run_finished' && onPlanRunFinished) {
    const finished = planRunFinishedEvent(fullState, binding.kernelSessionId)
    if (finished)
      onPlanRunFinished(
        phiSessionIdForBinding(binding),
        deliveryReplay === true ? { ...finished, deliveryReplay: true } : finished
      )
  }
  if (deliveryReplay !== true) binding.sink.event({ type, ...rendererPayload } as PhiAgentEvent)
}

function rememberMappedRunId(
  binding: SessionBinding,
  kernelRunId: string,
  hostRunId: string
): void {
  if (!binding.runIdMap) return
  binding.runIdMap.set(kernelRunId, hostRunId)
  if (binding.runIdMap.size > 64) {
    const oldest = binding.runIdMap.keys().next().value
    if (oldest !== undefined) binding.runIdMap.delete(oldest)
  }
}

function resolveApprovalRunId(
  binding: SessionBinding,
  payload: Record<string, JsonValue>,
  eventRunId: string | undefined
): string | undefined {
  if (eventRunId === undefined) return undefined
  const known = binding.runIdMap?.get(eventRunId)
  if (known) return known
  const isSubagent = Boolean(stringValue(payload.agentRunId))
  if (!isSubagent && binding.pendingHostRunId) {
    const claimedByDifferentRun =
      binding.runIdMap !== undefined &&
      [...binding.runIdMap.entries()].some(
        ([kernelRunId, hostRunId]) =>
          hostRunId === binding.pendingHostRunId && kernelRunId !== eventRunId
      )
    if (!claimedByDifferentRun) {
      const hostRunId = binding.pendingHostRunId
      rememberMappedRunId(binding, eventRunId, hostRunId)
      binding.pendingHostRunId = undefined
      return hostRunId
    }
  }
  return eventRunId
}

export function projectKernelEvent(
  binding: SessionBinding,
  event: KernelEventFrame,
  payload: Record<string, JsonValue> | undefined,
  onPlanRunFinished?: (phiSessionId: string, event: PlanRunFinishedEvent) => void,
  onResearchPlanUpdate?: (
    phiSessionId: string,
    runId: string,
    pause?: ResearchPlanPausedEvent,
    snapshot?: PlanRunTimelineSnapshot
  ) => void
): void {
  if (event.type === 'session.event') {
    binding.streamingAccumulator ??= new StreamingMessageAccumulator()
    const payloadForDesktop = binding.streamingAccumulator.projectForDesktop(event.payload)
    const projected = phiEventFromWire(payloadForDesktop)
    if (projected) binding.sink.event(projected)
    return
  }
  if (event.type === 'run.completed') {
    binding.streamingAccumulator?.reset()
    return
  }
  if (event.type === 'session.state') {
    binding.state = stateFromKernel(event.payload, binding)
    binding.sink.state(structuredClone(binding.state))
    return
  }
  if (event.type === 'approval.requested' && payload) {
    const mappedRunId = resolveApprovalRunId(binding, payload, event.runId)
    const rawApproval = approvalFromEvent(payload, mappedRunId)
    const policyEnforcedByKernel =
      (binding.protocolMinor ?? 0) >= TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR
    const approval = rawApproval
      ? {
          ...rawApproval,
          kernelSessionId: binding.kernelSessionId,
          ...(policyEnforcedByKernel ? { policyEnforcedByKernel: true as const } : {})
        }
      : undefined
    if (approval) {
      binding.pendingApprovalIds?.add(approval.requestId)
      writeAppLog({
        event: 'approval_projected',
        sessionId: phiSessionIdForBinding(binding),
        ...(approval.runId ? { runId: approval.runId } : {}),
        metadata: {
          approvalId: approval.requestId,
          stage: 'projected',
          ...(approval.toolCallId ? { toolCallId: approval.toolCallId } : {}),
          ...(approval.agentRunId ? { agentRunId: approval.agentRunId } : {})
        }
      })
      binding.sink.approval?.(approval)
    }
    return
  }
  if (event.type === 'agentRun.started') {
    binding.activeAgentRuns += 1
    const runId = stringValue(payload?.runId)
    const agent = stringValue(payload?.agent)
    if (runId && agent) binding.activeAgentRunOwners?.set(runId, agent)
  }
  if (event.type === 'agentRun.step' && payload) {
    const run =
      payload.run !== null && typeof payload.run === 'object' && !Array.isArray(payload.run)
        ? (payload.run as Record<string, JsonValue>)
        : undefined
    const runId = stringValue(run?.runId)
    const agent = stringValue(run?.agent)
    if (
      runId &&
      agent &&
      binding.activeAgentRunOwners &&
      !binding.activeAgentRunOwners.has(runId)
    ) {
      binding.activeAgentRunOwners.set(runId, agent)
    }
  }
  if (event.type === 'agentRun.finished') {
    binding.activeAgentRuns = Math.max(0, binding.activeAgentRuns - 1)
    const runId = stringValue(payload?.runId)
    if (runId) {
      binding.activeAgentRunOwners?.delete(runId)
      binding.sink.agentRunFinished?.(runId)
    }
    if (payload?.origin === 'host' && !stringValue(payload.toolCallId)) {
      binding.sink.event({
        type: 'agent_run_finished_host',
        ...payload,
        ...(binding.logicalSessionId ? { agentSessionId: binding.logicalSessionId } : {})
      } as PhiAgentEvent)
      return
    }
  }
  if (event.type === 'planRun.updated' && payload) {
    projectPlanRunEvent(binding, payload, onPlanRunFinished, onResearchPlanUpdate)
    return
  }
  // Tool-origin agentRun.finished is not forwarded: the agent-run host already records the finish
  // on the conversation under the run's display name, and a second copy showed as a duplicate notice.
  const mapped: Record<string, string> = {
    'agentRun.started': 'agent_run_started',
    'agentRun.step': 'agent_run_step',
    'agentRun.reported': 'agent_run_reported',
    'interaction.cancelled': 'interaction_cancelled',
    'models.changed': 'model_changed'
  }
  if (event.type === 'interaction.cancelled' && payload) {
    const cancelledId = stringValue(payload.id)
    if (cancelledId) binding.pendingApprovalIds?.delete(cancelledId)
  }
  const type = mapped[event.type]
  if (type) {
    const runRecord = event.type === 'agentRun.step' ? record(payload?.run) : payload
    const isHostRun = runRecord?.origin === 'host' && !stringValue(runRecord.toolCallId)
    binding.sink.event({
      type,
      ...(payload ?? {}),
      ...(isHostRun && binding.logicalSessionId ? { agentSessionId: binding.logicalSessionId } : {})
    } as PhiAgentEvent)
  }
}
