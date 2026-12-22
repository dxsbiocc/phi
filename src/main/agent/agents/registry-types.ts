import type { PhiAgentEvent } from '../engine/types'
import { isAgentRunCancelActor, type AgentRunCancelActor } from '../../../shared/agentRunNotice'
import type { BackgroundAgentStepEntry } from '../../../shared/backgroundJobTypes'
import type { AgentReportStatus } from './report'
import type {
  AgentImage,
  AgentRunRequest,
  AgentRunResult,
  AgentRunToolStep,
  AgentSteerSource
} from './runner'

export { isAgentRunCancelActor, type AgentRunCancelActor, type AgentSteerSource }

export interface AgentRunCancelCause {
  actor: AgentRunCancelActor
  reason?: string
}

export type AgentRunState = 'queued' | 'running' | 'done' | 'error' | 'cancelled'
export type FinalAgentRunState = Extract<AgentRunState, 'done' | 'error' | 'cancelled'>
export type AgentRunOrigin = 'tool' | 'host'

export interface AgentRunSnapshot {
  id: string
  /** Stable definition/tool identity used for routing and fallback policy. */
  agent: string
  /** Per-run UI label; General supplies one while specialists keep `agent`. */
  displayName?: string
  task: string
  state: AgentRunState
  /** Started with `background: true`: nobody was waiting on the tool call. */
  background: boolean
  /** Who started the run. Absent values from older callers are treated as `tool`. */
  origin?: AgentRunOrigin
  startedAt: number
  completedAt?: number
  toolCalls?: number
  report?: string
  /** Machine-readable outcome supplied by native Phi agents. */
  reportStatus?: AgentReportStatus
  missingInputs?: string[]
  nextAgent?: string
  fallbackReason?: string
  /** For `error` and `cancelled`: the message naming the agent. */
  error?: string
  cancelActor?: AgentRunCancelActor
  cancelReason?: string
  /** The latest tool call the agent made, as one short line. */
  lastStep?: string
  /** Bounded rolling timeline of recent tool calls and progress steps (newest last). */
  recentSteps?: BackgroundAgentStepEntry[]
  /** Epoch ms when the currently running tool step started. */
  currentStepStartedAt?: number
  /** Number of steers queued/buffered and not yet consumed by the child session. */
  pendingSteerCount?: number
  /** Monotonically incremented each time a steer is accepted for this run. */
  steerEpoch?: number
  /** The main agent has been handed this run's outcome (agent_wait / agent_status). */
  reported?: boolean
  /** The delegation tool call that started it: the card in the chat that shows this run. */
  toolCallId?: string
}

export interface AgentRunListener {
  /** A run just started executing (foreground, background, or host-dispatched). */
  onStart?: (run: AgentRunSnapshot, task: string) => void
  /** A raw session event from the running subagent (delta-coalesced by runner). */
  onSessionEvent?: (run: AgentRunSnapshot, event: PhiAgentEvent) => void
  /** Fired synchronously before controller.abort() so listeners can cancel blocking approvals. */
  onCancelling?: (run: AgentRunSnapshot) => void
  /** A steer instruction was accepted (or buffered while queued/starting) for this run. */
  onSteered?: (
    run: AgentRunSnapshot,
    entry: { text: string; source: AgentSteerSource; createdAt: string }
  ) => void
  /** A run ended: done, failed or cancelled. */
  onFinish?: (run: AgentRunSnapshot) => void
  /** The main agent has just been handed a finished run's outcome, for the first time. */
  onReported?: (run: AgentRunSnapshot) => void
  /** The run made progress: a tool call started, streamed output, or finished. */
  onStep?: (run: AgentRunSnapshot, step: AgentRunToolStep) => void
}

export interface AgentRunLimits {
  /** Sessions running at once; further runs wait in a queue. */
  maxConcurrent: number
  /** Tool-origin runs one conversation may start in total. Stops a delegation loop. */
  maxRuns: number
}

export const DEFAULT_AGENT_RUN_LIMITS: AgentRunLimits = { maxConcurrent: 4, maxRuns: 64 }

export class AgentRunLimitError extends Error {
  constructor(readonly maxRuns: number) {
    super(
      `This conversation has already started ${maxRuns} agent runs, which is the limit. Finish the work with the results you have, or ask the user how to proceed.`
    )
    this.name = 'AgentRunLimitError'
  }
}

export type AgentRunFn = (request: AgentRunRequest) => Promise<AgentRunResult>

export interface AgentLaunchInput {
  agent: string
  planStep?: true
  planRunId?: string
  stepId?: string
  displayName?: string
  task: string
  /** Clean delegated instruction for the child transcript UI (before execution-context wrapping or researchQuestion substitution). */
  displayTask?: string
  /** Opt-in to a bounded scientific report for this caller-owned question. */
  researchQuestion?: string
  /** Optional exclusive output directories or file paths declared at dispatch time. */
  explicitWritePaths?: readonly string[]
  images?: AgentImage[]
  runner: AgentRunFn
  background: boolean
  /** Defaults to `tool`; `host` runs have no delegation card in the chat. */
  origin?: AgentRunOrigin
  /** Durable caller identity. Kernel sessions assign one for model-origin starts. */
  requestId?: string
  /** Cancels a foreground run when it fires. Ignored for background runs, which outlive their tool call. */
  signal?: AbortSignal
  /** The delegation tool call that starts this run. */
  toolCallId?: string
  onProgress?: (line: string, runId: string) => void
  onToolStep?: (step: AgentRunToolStep, runId: string) => void
}

export interface AgentRunAdmission {
  /**
   * Allocates an id that is unique for this conversation's durable history.
   * Kernel sessions supply it so a process restart cannot reuse a persisted id.
   */
  nextRunId?: () => string
  /** Must durably accept the request before the child can become visible or execute. */
  accept(runId: string, input: AgentLaunchInput): Promise<void>
  /** Must durably bind the accepted request to its child id before execution begins. */
  started(runId: string, snapshot: AgentRunSnapshot, actualTask?: string): Promise<void>
  /** Records an accepted request whose child registration could not be proven. */
  unknown(runId: string, error: unknown): Promise<void>
}

export interface AgentRunHandle {
  id: string
  /** Settles when the run ends, however it ends; never rejects. */
  done: Promise<AgentRunSnapshot>
}

export interface AgentWaitOptions {
  timeoutMs: number
  /** `all` (default) waits for every targeted run, `any` for the first to finish. */
  mode?: 'all' | 'any'
  /** Stops the wait, not the runs. */
  signal?: AbortSignal
}

export interface AgentWaitResult {
  runs: AgentRunSnapshot[]
  timedOut: boolean
}

export async function raceWithGrace(work: Promise<unknown>, graceMs: number): Promise<boolean> {
  const clamped = Math.max(0, graceMs)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), clamped)
        timer.unref?.()
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const MAX_CANCEL_REASON_CHARS = 240

export function normalizeCancelReason(reason: string | undefined): string | undefined {
  if (typeof reason !== 'string') return undefined
  const trimmed = reason.replace(/\s+/g, ' ').trim()
  if (!trimmed) return undefined
  return trimmed.length > MAX_CANCEL_REASON_CHARS
    ? `${trimmed.slice(0, MAX_CANCEL_REASON_CHARS - 1)}…`
    : trimmed
}

export function isFinalAgentRunState(state: unknown): state is FinalAgentRunState {
  return state === 'done' || state === 'error' || state === 'cancelled'
}
