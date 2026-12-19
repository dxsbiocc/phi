import type { JsonValue } from './json'

export const PHI_KERNEL_PROTOCOL_VERSION = { major: 1, minor: 5 } as const
export const SESSION_FORK_CUT_PROTOCOL_MINOR = 1
export const PLAN_EXECUTION_V2_PROTOCOL_MINOR = 2
export const APPROVAL_RECONCILIATION_PROTOCOL_MINOR = 3
export const STREAMING_DELTA_PROTOCOL_MINOR = 4
export const TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR = 5

/** Gate requests that require V2 before dispatch. Reads and stops depend on the stored run version. */
export function requiresPlanExecutionV2(method: string, params: JsonValue): boolean {
  if (
    method === 'planRuns.retryStep' ||
    method === 'planRuns.skipStep' ||
    method === 'planRuns.replan'
  ) {
    return true
  }
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return false
  return (
    (method === 'session.plan.enter' && params.execute === true) ||
    (method === 'agentRuns.start' && params.planStep === true) ||
    (method === 'planReview.request' && params.steps !== undefined)
  )
}

export const MAX_FRAME_BYTES = 1024 * 1024
export const MAX_ERROR_DETAIL_BYTES = 4 * 1024
export const MAX_CLIENT_RUN_KEY_LENGTH = 256

export const KERNEL_STDIO_FRAMES_ENV = 'PHI_KERNEL_STDIO_FRAMES'
export const KERNEL_STDIO_FRAME_PREFIX = 'PHI-KERNEL '

export const KERNEL_V1_METHODS = [
  'kernel.hello',
  'session.create',
  'session.open',
  'session.takeoverOlderBuild',
  'session.probeOlderBuildLock',
  'session.adopt',
  'sessions.list',
  'session.prompt',
  'session.followUp',
  // K3-1 kernel-owned planning and specialist-run control.
  'session.plan.enter',
  'session.plan.cancel',
  'planRuns.list',
  'planRuns.get',
  'planRuns.retryStep',
  'planRuns.skipStep',
  'planRuns.replan',
  'planRuns.stop',
  'agentRuns.start',
  'agentRuns.list',
  'agentRuns.wait',
  'agentRuns.steer',
  'agentRuns.stop',
  // K3-2 resource and OMP async shell-job capabilities.
  'resources.reload',
  'shellJobs.list',
  'shellJobs.cancel',
  // K3-2 kernel-owned full-history fork.
  'session.fork',
  'session.abort',
  'session.snapshot',
  'session.setModel',
  'session.setThinkingLevel',
  'session.contextUsage',
  'session.compact',
  'session.getAutoCompaction',
  'session.setAutoCompaction',
  // K3-3 desktop-owned project memory, always bound to the request session.
  'memory.read',
  'memory.deleteLesson',
  'memory.clear',
  'session.close',
  'models.catalog',
  'modelAccess.configure',
  'events.subscribe',
  'approval.respond',
  'session.policy.set'
] as const

export type KernelV1Method = (typeof KERNEL_V1_METHODS)[number]

export const KERNEL_EVENT_SESSION_EVENT = 'session.event'
export const KERNEL_EVENT_SESSION_STATE = 'session.state'
export const KERNEL_EVENT_APPROVAL_REQUESTED = 'approval.requested'
export const KERNEL_EVENT_INTERACTION_CANCELLED = 'interaction.cancelled'
export const KERNEL_EVENT_RUN_COMPLETED = 'run.completed'
export const KERNEL_EVENT_MODELS_CHANGED = 'models.changed'
export const KERNEL_EVENT_PLAN_RUN_UPDATED = 'planRun.updated'
export const KERNEL_EVENT_AGENT_RUN_STARTED = 'agentRun.started'
export const KERNEL_EVENT_AGENT_RUN_STEP = 'agentRun.step'
export const KERNEL_EVENT_AGENT_RUN_FINISHED = 'agentRun.finished'
export const KERNEL_EVENT_AGENT_RUN_REPORTED = 'agentRun.reported'
export const KERNEL_EVENT_CONTROLLER_SUPERSEDED = 'controller.superseded'

export const KERNEL_V1_EVENT_TYPES = [
  KERNEL_EVENT_SESSION_EVENT,
  KERNEL_EVENT_SESSION_STATE,
  KERNEL_EVENT_APPROVAL_REQUESTED,
  KERNEL_EVENT_INTERACTION_CANCELLED,
  KERNEL_EVENT_RUN_COMPLETED,
  KERNEL_EVENT_MODELS_CHANGED,
  KERNEL_EVENT_PLAN_RUN_UPDATED,
  KERNEL_EVENT_AGENT_RUN_STARTED,
  KERNEL_EVENT_AGENT_RUN_STEP,
  KERNEL_EVENT_AGENT_RUN_FINISHED,
  KERNEL_EVENT_AGENT_RUN_REPORTED
] as const

export type KernelV1EventType = (typeof KERNEL_V1_EVENT_TYPES)[number]
