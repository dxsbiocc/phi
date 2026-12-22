/**
 * The runs of one conversation's specialist agents. Foreground and background
 * delegations share it, so they share one set of limits and one place to look a
 * run up, steer it, or stop it. It knows nothing about sessions or the SDK: the
 * work itself is an injected runner (see runner.ts), which keeps this testable
 * with fakes — see tests/phi-agent-runs.test.ts.
 */
import type { PhiAgentEvent } from '../engine/types'
import {
  verifiedWrapperPublication,
  relatedPublicationFiles,
  type WrapperPublication
} from './research-publication'
import type { WrapperJobStatus } from '../wrappers/composition/job-types'
import {
  AgentCancelledError,
  AgentTimeoutError,
  describeToolStart,
  type AgentImage,
  type AgentRunControl,
  type AgentRunRequest,
  type AgentRunResult,
  type AgentRunToolStep,
  type AgentSteerSource
} from './runner'
import { parseAgentReport, requireDeclaredCompletion, type AgentReportStatus } from './report'
import {
  failedResearchReport,
  isResearchQuestion,
  readScientificHandoff,
  RESEARCH_HANDOFF_PROTOCOL,
  summarizeSpecialistRuntimeError
} from './research-handoff'

import { PLAN_INSPECT_STEP_AGENT } from '../../../shared/planRunTypes'
import { errorMessage } from '../../../shared/errorCodes'
import { isAgentRunCancelActor, type AgentRunCancelActor } from '../../../shared/agentRunNotice'
import type { BackgroundAgentStepEntry } from '../../../shared/backgroundJobTypes'
import { hostBlockedReport, PlanHostBlockedError } from './plan-host-block'
import { computeToolStepUpdate, recordProgressStep, settleStepsForRunState } from './recent-steps'
import { agentRunDisplayName, runtimeDiagnosticCandidate } from './runtime-diagnostics'
import { WriteLeaseStore } from './write-leases'

export { agentRunDisplayName, isAgentRunCancelActor, type AgentRunCancelActor }
export type { AgentSteerSource }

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

interface RunRecord {
  /** Host status only. Never exposed in receipts, reports, tool results or parent history. */
  publications?: Map<string, WrapperPublication>
  snapshot: AgentRunSnapshot
  input: AgentLaunchInput
  controller: AbortController
  control?: AgentRunControl
  stopping?: boolean
  cleanupPromise?: Promise<void>
  currentStepId?: string
  bufferedSteers: Array<{ message: string; source: AgentSteerSource }>
  flushingSteers?: Promise<void>
  cancelCause?: AgentRunCancelCause
  done: Promise<AgentRunSnapshot>
  settle: (snapshot: AgentRunSnapshot) => void
  detachSignal?: () => void
}

async function raceWithGrace(work: Promise<unknown>, graceMs: number): Promise<boolean> {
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

function normalizeCancelReason(reason: string | undefined): string | undefined {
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

const PRIOR_FAILURE_MEMORY_LIMIT = 3
const PRIOR_FAILURE_LINE_MAX_CHARS = 400

function isFailedAttemptSnapshot(snapshot: AgentRunSnapshot): boolean {
  return (
    snapshot.state === 'error' ||
    (snapshot.state === 'done' &&
      (snapshot.reportStatus === 'failed' ||
        snapshot.reportStatus === 'partial' ||
        snapshot.reportStatus === 'blocked' ||
        snapshot.reportStatus === 'not_found'))
  )
}

function unwrapFailedResearchAnswer(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.status === 'failed' &&
      typeof parsed.originalQuestion === 'string' &&
      typeof parsed.answer === 'string' &&
      parsed.answer.trim()
    ) {
      return parsed.answer.trim()
    }
  } catch {
    return undefined
  }
  return undefined
}

function summarizeResearchFailure(record: RunRecord, researchQuestion: string): string {
  const { snapshot } = record
  if (snapshot.report && record.input.researchQuestion === researchQuestion) {
    const handoff = readScientificHandoff(snapshot.report, researchQuestion, snapshot.reportStatus)
    if (handoff.structured) {
      const parsed = JSON.parse(handoff.text) as { answer?: string; rationale?: string }
      const detail = [parsed.answer, parsed.rationale].filter(Boolean).join(' ')
      if (detail) return detail.slice(0, PRIOR_FAILURE_LINE_MAX_CHARS)
    }
  }
  if (snapshot.state === 'error' || snapshot.state === 'cancelled') {
    const unwrapped = unwrapFailedResearchAnswer(snapshot.error)
    if (unwrapped) return unwrapped.slice(0, PRIOR_FAILURE_LINE_MAX_CHARS)
  }
  const safeErr = summarizeSpecialistRuntimeError(snapshot.error)
  return safeErr ?? 'Previous attempt did not produce a valid verified scientific handoff.'
}

function summarizePriorFailure(record: RunRecord, researchQuestion?: string): string | undefined {
  if (researchQuestion !== undefined) return summarizeResearchFailure(record, researchQuestion)
  const { snapshot } = record
  const raw = (snapshot.error || snapshot.report || '').replace(/\s+/g, ' ').trim()
  if (!raw) return undefined
  return raw.length > PRIOR_FAILURE_LINE_MAX_CHARS
    ? `${raw.slice(0, PRIOR_FAILURE_LINE_MAX_CHARS - 1)}…`
    : raw
}

function taskForParent(input: AgentLaunchInput): string {
  if (input.researchQuestion !== undefined && !isResearchQuestion(input.researchQuestion)) {
    throw new Error('A research handoff needs a concise, non-empty original research question.')
  }
  const displayTask = input.displayTask?.trim()
  if (displayTask) return displayTask
  return input.researchQuestion ?? input.task
}

export class AgentRunRegistry {
  readonly writeLeases = new WriteLeaseStore()
  private readonly limits: AgentRunLimits
  private readonly now: () => number
  private readonly runs = new Map<string, RunRecord>()
  private readonly queue: RunRecord[] = []
  private readonly listeners = new Set<AgentRunListener>()
  private readonly finishBarriers = new Map<string, Set<Promise<void>>>()
  private active = 0
  private sequence = 0
  private toolRuns = 0
  private readonly admission?: AgentRunAdmission

  constructor(
    options: {
      limits?: Partial<AgentRunLimits>
      now?: () => number
      admission?: AgentRunAdmission
    } = {}
  ) {
    this.limits = { ...DEFAULT_AGENT_RUN_LIMITS, ...options.limits }
    this.now = options.now ?? Date.now
    this.admission = options.admission
  }

  /**
   * Registers a best-effort async barrier (e.g. draining a child transcript queue) that
   * completion announcers can await before emitting parent-level completion.
   */
  registerFinishBarrier(runId: string, barrier: Promise<unknown>): void {
    let set = this.finishBarriers.get(runId)
    if (!set) {
      set = new Set()
      this.finishBarriers.set(runId, set)
    }
    const settled = Promise.resolve(barrier).then(
      () => undefined,
      () => undefined
    )
    set.add(settled)
    void settled.finally(() => {
      const current = this.finishBarriers.get(runId)
      if (!current) return
      current.delete(settled)
      if (current.size === 0) this.finishBarriers.delete(runId)
    })
  }

  /** Waits up to `timeoutMs` for all finish barriers registered for `runId` to settle. */
  async awaitFinishBarriers(runId: string, timeoutMs = 3000): Promise<void> {
    const barriers = this.finishBarriers.get(runId)
    if (!barriers || barriers.size === 0) return
    await raceWithGrace(Promise.all([...barriers]), timeoutMs)
  }

  launch(input: AgentLaunchInput): AgentRunHandle {
    if (this.admission) {
      throw new Error('Durable agent runs must be started through AgentRunRegistry.start().')
    }
    return this.prepare(input, true)
  }

  async start(input: AgentLaunchInput): Promise<AgentRunHandle> {
    if (!this.admission) return this.launch(input)
    const handle = this.prepare(input, false)
    try {
      // Receipts can later be replayed into the parent. The child alone needs
      // the complete step instructions (which can contain upstream output).
      const admissionInput =
        input.researchQuestion === undefined ? input : { ...input, task: input.researchQuestion }
      await this.admission.accept(handle.id, admissionInput)
      const snapshot = this.get(handle.id)
      if (!snapshot) throw new Error(`Agent run disappeared during admission: ${handle.id}`)
      await this.admission.started(handle.id, snapshot, input.task)
      this.pump()
      return handle
    } catch (error) {
      const record = this.runs.get(handle.id)
      if (record && record.snapshot.state === 'queued') {
        const index = this.queue.indexOf(record)
        if (index >= 0) this.queue.splice(index, 1)
        this.runs.delete(handle.id)
        this.writeLeases.releaseRun(handle.id)
        if ((input.origin ?? 'tool') === 'tool') this.toolRuns -= 1
      }
      await this.admission.unknown(handle.id, error).catch(() => undefined)
      throw error
    }
  }

  private prepare(input: AgentLaunchInput, pump: boolean): AgentRunHandle {
    const task = taskForParent(input)
    const origin = input.origin ?? 'tool'
    if (origin === 'tool' && (input.planStep || input.agent === PLAN_INSPECT_STEP_AGENT)) {
      throw new Error('Plan step inspectors and plan dispatch are reserved for host orchestration.')
    }
    if (origin === 'tool' && this.toolRuns >= this.limits.maxRuns) {
      throw new AgentRunLimitError(this.limits.maxRuns)
    }
    // Host runs are bounded by plan step/retry/replan limits, so only tool-driven
    // delegation loops consume the per-conversation maxRuns allowance.
    if (origin === 'tool') this.toolRuns += 1

    const id = this.admission?.nextRunId?.() ?? `run_${++this.sequence}`
    let settle!: (snapshot: AgentRunSnapshot) => void
    const done = new Promise<AgentRunSnapshot>((resolve) => {
      settle = resolve
    })
    const record: RunRecord = {
      snapshot: {
        id,
        agent: input.agent,
        ...(input.displayName ? { displayName: input.displayName } : {}),
        task,
        state: 'queued',
        background: input.background,
        origin,
        startedAt: this.now(),
        ...(input.toolCallId ? { toolCallId: input.toolCallId } : {})
      },
      input,
      controller: new AbortController(),
      bufferedSteers: [],
      done,
      settle
    }
    this.runs.set(id, record)
    this.queue.push(record)
    this.registerWriteLease(id, input)

    if (input.signal && !input.background) {
      const { signal } = input
      const onAbort = (): void => {
        this.stop(id, { actor: 'parent_signal' })
      }
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
        record.detachSignal = () => signal.removeEventListener('abort', onAbort)
      }
    }

    if (pump) this.pump()
    return { id, done }
  }

  private registerWriteLease(runId: string, input: AgentLaunchInput): void {
    this.writeLeases.registerRun({
      runId,
      agentName: input.agent,
      ...(input.displayName ? { displayName: input.displayName } : {}),
      task: input.task,
      ...(input.explicitWritePaths ? { explicitWritePaths: input.explicitWritePaths } : {})
    })
  }

  get(id: string): AgentRunSnapshot | undefined {
    const record = this.runs.get(id)
    return record ? { ...record.snapshot } : undefined
  }

  list(): AgentRunSnapshot[] {
    return [...this.runs.values()].map((record) => ({ ...record.snapshot }))
  }

  recordWrapperPublication(childId: string, status: WrapperJobStatus): void {
    const child = this.runs.get(childId)
    if (!child || child.input.agent !== 'Wrapper' || child.snapshot.state !== 'running') return
    const publication = verifiedWrapperPublication(status)
    if (!publication) return
    child.publications ??= new Map()
    child.publications.set(status.runId, publication)
  }

  /** Only a real delegation on the current user branch can carry its question to the next child. */
  questionForCalls(toolCallIds: ReadonlySet<string>): string | undefined {
    for (const { snapshot, input } of [...this.runs.values()].reverse()) {
      if (input.researchQuestion && snapshot.toolCallId && toolCallIds.has(snapshot.toolCallId))
        return input.researchQuestion
    }
    return undefined
  }

  /** Only registered scientific delegations from the caller's active branch can supply findings. */
  researchFindings(
    toolCallIds: ReadonlySet<string>,
    canonicalPath?: (reference: string) => string | undefined
  ): Array<{ evidence: string[]; answer: string; interpretation: string }> {
    const findings: Array<{ evidence: string[]; answer: string; interpretation: string }> = []
    const publications = new Map<string, WrapperPublication>()
    const visible = [...this.runs.values()].filter(
      ({ snapshot }) => snapshot.toolCallId && toolCallIds.has(snapshot.toolCallId)
    )
    for (const child of visible)
      for (const [id, output] of child.publications ?? []) publications.set(id, output)
    for (const { input, snapshot } of visible) {
      if (!input.researchQuestion || snapshot.state !== 'done' || !snapshot.report) continue
      const report = readScientificHandoff(
        snapshot.report,
        input.researchQuestion,
        snapshot.reportStatus
      )
      if (!report.structured) continue
      const { evidence, answer, interpretation } = JSON.parse(report.text) as {
        evidence: string[]
        answer: string
        interpretation: string
      }
      // Require one unambiguous published primary; an output directory or shared filename is insufficient.
      const related =
        canonicalPath && publications.size && report.status === 'completed'
          ? relatedPublicationFiles(evidence, [...publications.values()], canonicalPath)
          : []
      findings.push({ evidence: [...new Set([...evidence, ...related])], answer, interpretation })
    }
    return findings.reverse()
  }

  fallbackReadiness(
    agent: string,
    afterFailures: number
  ): { allowed: boolean; failures: number; reason?: string } {
    const attempts = [...this.runs.values()]
      .map((record) => record.snapshot)
      .filter((run) => run.agent === agent)
    const latest = attempts.at(-1)
    if (!latest) {
      return { allowed: false, failures: 0, reason: `${agent} must be delegated first.` }
    }
    if (!isFinalAgentRunState(latest.state)) {
      return { allowed: false, failures: 0, reason: `${agent} is still ${latest.state}.` }
    }

    let failures = 0
    for (const run of attempts.toReversed()) {
      const failed =
        run.state === 'error' ||
        (run.state === 'done' &&
          (run.reportStatus === 'not_found' ||
            run.reportStatus === 'blocked' ||
            run.reportStatus === 'failed'))
      if (!failed) break
      failures += 1
    }
    return failures >= afterFailures
      ? { allowed: true, failures }
      : {
          allowed: false,
          failures,
          reason: `${agent} fallback needs ${afterFailures} consecutive not-found, blocked, or failed attempt(s); ${failures} recorded.`
        }
  }

  subscribe(listener: AgentRunListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Records that the main agent has been handed a finished run's outcome, so
   * nobody needs to wake it up with the same news. True only the first time.
   */
  markReported(id: string): boolean {
    const record = this.runs.get(id)
    if (!record || !isFinalAgentRunState(record.snapshot.state) || record.snapshot.reported) {
      return false
    }
    record.snapshot = { ...record.snapshot, reported: true }
    this.notify((listener) => listener.onReported?.({ ...record.snapshot }))
    return true
  }

  /** True when cancellation was requested for a still-running run. */
  isStopping(id: string): boolean {
    const record = this.runs.get(id)
    return record?.stopping === true && !isFinalAgentRunState(record.snapshot.state)
  }

  /** Associates an async resource cleanup promise (e.g. child processes) with a run for stopAndSettle. */
  trackCleanup(id: string, cleanup: Promise<void>): void {
    const record = this.runs.get(id)
    if (!record) return
    const safe = cleanup.catch(() => undefined)
    record.cleanupPromise = record.cleanupPromise
      ? Promise.all([record.cleanupPromise, safe]).then(() => undefined)
      : safe
  }

  /** Stops one run. False when there is no such run or it has already ended. */
  stop(id: string, cause?: AgentRunCancelCause): boolean {
    const record = this.runs.get(id)
    if (!record || isFinalAgentRunState(record.snapshot.state)) return false

    if (cause && !record.cancelCause) {
      record.cancelCause = cause
    }

    if (record.snapshot.state === 'queued') {
      const index = this.queue.indexOf(record)
      if (index >= 0) this.queue.splice(index, 1)
      this.finish(record, {
        state: 'cancelled',
        error: new AgentCancelledError(agentRunDisplayName(record.snapshot)).message
      })
    } else {
      if (!record.stopping) {
        record.stopping = true
        this.notify((listener) => listener.onCancelling?.({ ...record.snapshot }))
      }
      // The runner ends the session and rejects; finish() happens when it does.
      record.controller.abort()
    }
    return true
  }

  /**
   * Requests cancellation and waits up to `graceMs` for the run (and any tracked cleanup)
   * to reach a final state before returning.
   */
  async stopAndSettle(
    id: string,
    cause?: AgentRunCancelCause,
    graceMs = 1500
  ): Promise<{ stopped: boolean; settled: boolean; state: AgentRunState }> {
    const stopped = this.stop(id, cause)
    const record = this.runs.get(id)
    if (!stopped) {
      return { stopped: false, settled: true, state: record?.snapshot.state ?? 'done' }
    }
    if (!record || isFinalAgentRunState(record.snapshot.state)) {
      return { stopped: true, settled: true, state: record?.snapshot.state ?? 'cancelled' }
    }
    const settleWork = record.done.then(() => record.cleanupPromise?.catch(() => undefined))
    const finishedInTime = await raceWithGrace(settleWork, graceMs)
    const state = record.snapshot.state
    return { stopped: true, settled: finishedInTime && isFinalAgentRunState(state), state }
  }

  stopAll(cause?: AgentRunCancelCause): void {
    for (const id of [...this.runs.keys()]) this.stop(id, cause)
  }

  /** Delivers a message to a running agent (or buffers it while queued/starting). */
  async steer(id: string, message: string, source: AgentSteerSource = 'main_agent'): Promise<void> {
    const record = this.require(id)
    const { state, agent } = record.snapshot
    if (isFinalAgentRunState(state)) {
      throw new Error(`Run ${id} (${agent}) has already finished, so it cannot be steered.`)
    }
    if (record.stopping) {
      throw new Error(`Run ${id} (${agent}) is stopping, so it cannot be steered.`)
    }
    if (state === 'queued' || !record.control) {
      this.bufferSteer(record, message, source)
      return
    }
    if (record.flushingSteers) {
      await record.flushingSteers
      if (isFinalAgentRunState(record.snapshot.state) || record.stopping) {
        throw new Error(`Run ${id} (${agent}) is no longer active, so it cannot be steered.`)
      }
    }
    this.incrementSteerCounters(record)
    try {
      await record.control.steer(message, source)
    } catch (error) {
      this.decrementPendingSteer(record)
      throw error
    }
    this.emitSteered(record, message, source)
  }

  private bufferSteer(record: RunRecord, message: string, source: AgentSteerSource): void {
    record.bufferedSteers.push({ message, source })
    this.incrementSteerCounters(record)
    this.emitSteered(record, message, source)
  }

  private incrementSteerCounters(record: RunRecord): void {
    this.patch(record, {
      pendingSteerCount: (record.snapshot.pendingSteerCount ?? 0) + 1,
      steerEpoch: (record.snapshot.steerEpoch ?? 0) + 1
    })
    this.writeLeases.bumpSteerEpoch(record.snapshot.id)
  }

  private decrementPendingSteer(record: RunRecord): void {
    if (isFinalAgentRunState(record.snapshot.state)) return
    this.patch(record, {
      pendingSteerCount: Math.max(0, (record.snapshot.pendingSteerCount ?? 0) - 1)
    })
  }

  private emitSteered(record: RunRecord, text: string, source: AgentSteerSource): void {
    const createdAt = new Date(this.now()).toISOString()
    this.notify((listener) =>
      listener.onSteered?.({ ...record.snapshot }, { text, source, createdAt })
    )
  }

  private drainBufferedSteersForInitialPrompt(
    record: RunRecord
  ): Array<{ message: string; source: AgentSteerSource }> {
    if (record.bufferedSteers.length === 0) return []
    const drained = record.bufferedSteers.splice(0, record.bufferedSteers.length)
    this.patch(record, {
      pendingSteerCount: Math.max(0, (record.snapshot.pendingSteerCount ?? 0) - drained.length)
    })
    return drained
  }

  private flushBufferedSteers(record: RunRecord): Promise<void> {
    if (record.bufferedSteers.length === 0 || !record.control) return Promise.resolve()
    const runFlush = async (): Promise<void> => {
      while (record.bufferedSteers.length > 0) {
        if (record.stopping || isFinalAgentRunState(record.snapshot.state) || !record.control) {
          record.bufferedSteers.length = 0
          return
        }
        const item = record.bufferedSteers.shift()!
        try {
          await record.control.steer(item.message, item.source)
        } catch {
          this.decrementPendingSteer(record)
        }
      }
    }
    const promise = runFlush().finally(() => {
      if (record.flushingSteers === promise) record.flushingSteers = undefined
    })
    record.flushingSteers = promise
    return promise
  }

  async wait(
    ids: readonly string[] | undefined,
    options: AgentWaitOptions
  ): Promise<AgentWaitResult> {
    const targets = ids
      ? ids.map((id) => this.require(id))
      : [...this.runs.values()].filter((record) => !isFinalAgentRunState(record.snapshot.state))
    if (targets.length === 0) return { runs: [], timedOut: false }

    const dones = targets.map((record) => record.done)
    const finished = options.mode === 'any' ? Promise.race(dones) : Promise.all(dones)
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const timedOut = await new Promise<boolean>((resolve) => {
      void finished.then(() => resolve(false))
      timer = setTimeout(() => resolve(true), options.timeoutMs)
      onAbort = () => resolve(true)
      if (options.signal?.aborted) resolve(true)
      else options.signal?.addEventListener('abort', onAbort, { once: true })
    })
    clearTimeout(timer)
    if (onAbort) options.signal?.removeEventListener('abort', onAbort)

    return { runs: targets.map((record) => ({ ...record.snapshot })), timedOut }
  }

  private require(id: string): RunRecord {
    const record = this.runs.get(id)
    if (!record) throw new Error(`Unknown run: ${id}`)
    return record
  }

  private pump(): void {
    while (this.active < this.limits.maxConcurrent && this.queue.length > 0) {
      const record = this.queue.shift()
      if (!record || record.snapshot.state !== 'queued') continue
      record.snapshot = { ...record.snapshot, state: 'running' }
      this.active += 1
      void this.execute(record)
    }
  }

  private priorFailureMemory(agent: string, excludeId: string, researchQuestion?: string): string {
    const failed = [...this.runs.values()]
      .filter(
        (candidate) =>
          candidate.snapshot.id !== excludeId &&
          candidate.snapshot.agent === agent &&
          (candidate.snapshot.origin ?? 'tool') === 'tool' &&
          isFailedAttemptSnapshot(candidate.snapshot)
      )
      .slice(-PRIOR_FAILURE_MEMORY_LIMIT)
    if (failed.length === 0) return ''
    const lines = failed
      .map((candidate) => {
        const summary = summarizePriorFailure(candidate, researchQuestion)
        if (!summary) return undefined
        const outcome =
          candidate.snapshot.state === 'error'
            ? 'error'
            : (candidate.snapshot.reportStatus ?? 'failed')
        return `- ${candidate.snapshot.id} (${outcome}): ${summary}`
      })
      .filter((line): line is string => line !== undefined)
    if (lines.length === 0) return ''
    return [
      `## Prior failed attempts by ${agent} in this conversation`,
      'The following earlier attempt(s) did not succeed. Inspect existing workspace files first, avoid repeating these mistakes, and address the underlying cause directly:',
      ...lines
    ].join('\n')
  }

  private async execute(record: RunRecord): Promise<void> {
    const { input } = record
    const question = input.researchQuestion
    const failureMemory =
      (input.origin ?? 'tool') === 'tool'
        ? this.priorFailureMemory(input.agent, record.snapshot.id, question)
        : ''
    const baseTask = failureMemory ? `${input.task}\n\n${failureMemory}` : input.task
    const transcriptTask = input.displayTask?.trim() || input.task
    this.notify((listener) => listener.onStart?.({ ...record.snapshot }, transcriptTask))
    try {
      const result = await input.runner({
        task:
          question === undefined
            ? baseTask
            : `${baseTask}\n\n${RESEARCH_HANDOFF_PROTOCOL}\nOriginal research question: ${JSON.stringify(question)}`,
        ...(input.origin === 'host' && input.planStep ? { planStep: true as const } : {}),
        ...(input.origin === 'host' && input.planStep && input.planRunId
          ? { planRunId: input.planRunId }
          : {}),
        ...(input.origin === 'host' && input.planStep && input.stepId
          ? { stepId: input.stepId }
          : {}),
        ...(question !== undefined ? { researchQuestion: question } : {}),
        ...(input.displayName ? { displayName: input.displayName } : {}),
        ...(input.images?.length ? { images: input.images } : {}),
        runId: record.snapshot.id,
        signal: record.controller.signal,
        onProgress: (line) => {
          if (question !== undefined) return
          this.patch(record, {
            lastStep: line,
            recentSteps: recordProgressStep(record.snapshot.recentSteps, this.now(), line)
          })
          input.onProgress?.(line, record.snapshot.id)
        },
        onToolStep: (rawStep) => {
          this.handleToolStep(record, rawStep, question)
        },
        onSessionEvent: (event) => {
          this.notify((listener) => listener.onSessionEvent?.({ ...record.snapshot }, event))
        },
        onControl: (control) => {
          record.control = control
          void this.flushBufferedSteers(record)
        },
        drainBufferedSteers: () => this.drainBufferedSteersForInitialPrompt(record),
        onSteerConsumed: () => {
          this.decrementPendingSteer(record)
        }
      })
      const parsed = parseAgentReport(result.text, question)
      const report = requireDeclaredCompletion(parsed)
      if (report.text) {
        this.finish(record, {
          state: 'done',
          report: report.text,
          reportStatus: report.status,
          missingInputs: report.missingInputs,
          ...(report.nextAgent ? { nextAgent: report.nextAgent } : {}),
          ...(report.fallbackReason ? { fallbackReason: report.fallbackReason } : {}),
          toolCalls: result.toolCalls
        })
      } else {
        this.finish(record, {
          state: 'error',
          toolCalls: result.toolCalls,
          error: `The ${agentRunDisplayName(record.snapshot)} agent finished but produced no report. Try again with a more specific task.`
        })
      }
    } catch (error) {
      if (error instanceof AgentCancelledError) {
        this.finish(record, { state: 'cancelled', error: error.message })
      } else if (error instanceof AgentTimeoutError) {
        this.finish(record, { state: 'error', error: error.message })
      } else if (error instanceof PlanHostBlockedError) {
        const report = hostBlockedReport(question, error.message)
        this.finish(record, {
          state: 'done',
          report: report.text,
          reportStatus: 'blocked',
          missingInputs: []
        })
      } else {
        const diagnostic =
          question === undefined
            ? undefined
            : summarizeSpecialistRuntimeError(runtimeDiagnosticCandidate(error))
        this.finish(record, {
          state: 'error',
          error:
            diagnostic ??
            `The ${agentRunDisplayName(record.snapshot)} agent failed: ${
              question === undefined ? errorMessage(error) : 'No scientific result was produced.'
            }`
        })
      }
    }
  }

  private handleToolStep(record: RunRecord, rawStep: AgentRunToolStep, question?: string): void {
    const parentStep: AgentRunToolStep =
      question === undefined
        ? rawStep
        : { id: rawStep.id, toolName: rawStep.toolName, status: rawStep.status }
    const stepLabel =
      parentStep.status === 'running' && parentStep.args !== undefined
        ? describeToolStart(parentStep.toolName, parentStep.args)
        : undefined
    const { changes, currentStepId } = computeToolStepUpdate({
      recentSteps: record.snapshot.recentSteps,
      currentStepId: record.currentStepId,
      currentStepStartedAt: record.snapshot.currentStepStartedAt,
      rawStep,
      stepLabel,
      now: this.now()
    })
    record.currentStepId = currentStepId
    if (Object.keys(changes).length > 0) this.patch(record, changes)
    record.input.onToolStep?.(parentStep, record.snapshot.id)
    // `onStep` feeds the user-facing SubagentSessionView timeline (redacted and
    // never injected into the parent LLM context), so keep full args/output/timing
    // even for research runs.
    this.notify((listener) => listener.onStep?.({ ...record.snapshot }, rawStep))
  }

  private patch(record: RunRecord, changes: Partial<AgentRunSnapshot>): void {
    const next: AgentRunSnapshot = { ...record.snapshot, ...changes }
    if ('currentStepStartedAt' in changes && changes.currentStepStartedAt === undefined) {
      delete next.currentStepStartedAt
    }
    if ('pendingSteerCount' in changes && changes.pendingSteerCount === undefined) {
      delete next.pendingSteerCount
    }
    record.snapshot = next
  }

  private finish(
    record: RunRecord,
    outcome: Pick<AgentRunSnapshot, 'state'> & Partial<AgentRunSnapshot>
  ): void {
    if (isFinalAgentRunState(record.snapshot.state)) return
    const wasRunning = record.snapshot.state === 'running'
    record.input.images = undefined
    if (outcome.state === 'cancelled' && record.cancelCause) {
      const cancelReason = normalizeCancelReason(record.cancelCause.reason)
      outcome = {
        ...outcome,
        cancelActor: record.cancelCause.actor,
        ...(cancelReason ? { cancelReason } : {})
      }
    }
    const question = record.input.researchQuestion
    if (question !== undefined && (outcome.state === 'error' || outcome.state === 'cancelled')) {
      // Raw error strings (including tool stderr) never enter scientific handoffs;
      // only redacted operational/transport failure summaries are surfaced.
      // Foreground failure consumers read error; background consumers may read only report.
      const diagnosticReason =
        outcome.state === 'cancelled' ? undefined : summarizeSpecialistRuntimeError(outcome.error)
      const unavailable = failedResearchReport(
        question,
        outcome.state === 'cancelled',
        diagnosticReason,
        outcome.state === 'cancelled' ? record.cancelCause?.actor : undefined
      ).text
      outcome = { ...outcome, report: unavailable, error: unavailable, reportStatus: 'failed' }
    }
    record.stopping = false
    record.bufferedSteers.length = 0
    record.currentStepId = undefined
    const settledSteps = settleStepsForRunState(
      outcome.recentSteps ?? record.snapshot.recentSteps,
      outcome.state
    )
    const finalSnapshot: AgentRunSnapshot = {
      ...record.snapshot,
      ...outcome,
      ...(settledSteps ? { recentSteps: settledSteps } : {}),
      completedAt: this.now()
    }
    delete finalSnapshot.currentStepStartedAt
    delete finalSnapshot.pendingSteerCount
    record.snapshot = finalSnapshot
    this.writeLeases.releaseRun(record.snapshot.id)
    record.detachSignal?.()
    if (wasRunning) this.active -= 1
    record.settle({ ...record.snapshot })
    this.notify((listener) => listener.onFinish?.({ ...record.snapshot }))
    this.pump()
  }

  /** A listener is someone else's code; it must never break a run or its siblings. */
  private notify(call: (listener: AgentRunListener) => void): void {
    for (const listener of [...this.listeners]) {
      try {
        call(listener)
      } catch {
        // Ignored by design.
      }
    }
  }
}
