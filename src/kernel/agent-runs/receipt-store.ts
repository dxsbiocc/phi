import { randomUUID } from 'node:crypto'
import { chmod, open, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { isAgentRunCancelActor, type AgentRunCancelActor } from '../../shared/agentRunNotice'
import type { AgentRunSnapshotDto } from '../../shared/kernel-protocol'
import type { AgentLaunchInput, AgentRunSnapshot } from '../../main/agent/agents/registry'
import { makeProtocolError } from '../protocol/errors'
import { pauseKernelTestPoint } from '../test-pause'

const RECEIPT_FILE = 'agent-runs.jsonl'
const MAX_RECEIPT_BYTES = 64 * 1024
const MAX_REQUEST_ID_BYTES = 256
const MAX_CANCEL_REASON_CHARS = 240
const MAX_RECEIPT_TASK_BYTES = 16 * 1024
const MAX_RECEIPT_REPORT_BYTES = 24 * 1024
const MAX_RECEIPT_ERROR_BYTES = 8 * 1024
const MAX_RECEIPT_LAST_STEP_BYTES = 4 * 1024

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffix = '…'
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const target = Math.max(0, maxBytes - suffixBytes)
  const buf = Buffer.from(text, 'utf8')
  let end = Math.min(buf.length, target)
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1
  if (end > 0) {
    const lead = buf[end - 1]!
    const seqLen =
      (lead & 0x80) === 0
        ? 1
        : (lead & 0xe0) === 0xc0
          ? 2
          : (lead & 0xf0) === 0xe0
            ? 3
            : (lead & 0xf8) === 0xf0
              ? 4
              : 1
    if (end - 1 + seqLen > target) end -= 1
  }
  return `${buf.subarray(0, end).toString('utf8')}${suffix}`
}

type AcceptedReceipt = {
  state: 'accepted'
  requestId: string
  agent: string
  task: string
  origin: 'tool' | 'host'
  background: boolean
  at: string
}

type StartedReceipt = {
  state: 'started'
  requestId: string
  runId: string
  startedAt: number
  toolCallId?: string
  at: string
}

type TerminalReceipt = {
  state: 'terminal'
  requestId: string
  runId?: string
  status: 'done' | 'error' | 'cancelled' | 'unknown'
  completedAt?: number
  toolCalls?: number
  report?: string
  reportStatus?: 'completed' | 'partial' | 'not_found' | 'blocked' | 'failed'
  missingInputs?: string[]
  error?: string
  cancelActor?: AgentRunCancelActor
  cancelReason?: string
  lastStep?: string
  reported?: boolean
  at: string
}

type ReportedReceipt = {
  state: 'reported'
  requestId: string
  runId: string
  at: string
}

type AgentRunReceipt = AcceptedReceipt | StartedReceipt | TerminalReceipt | ReportedReceipt

type ReceiptState = {
  accepted: AcceptedReceipt
  started?: StartedReceipt
  terminal?: TerminalReceipt
  reported?: ReportedReceipt
  finishing?: Promise<void>
  reporting?: Promise<void>
}

type SessionReceipts = {
  path?: string
  requests: Map<string, ReceiptState>
  runs: Map<string, ReceiptState>
  assigned: Map<string, string>
  usedRunIds: Set<string>
  sequence: number
  tail: Promise<void>
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

type ReceiptBase = { requestId: string; at: string }

function parseAccepted(
  input: Record<string, unknown>,
  base: ReceiptBase
): AcceptedReceipt | undefined {
  const agent = string(input.agent)
  const validOrigin = input.origin === 'tool' || input.origin === 'host'
  if (!agent || typeof input.task !== 'string' || !validOrigin) return undefined
  if (typeof input.background !== 'boolean') return undefined
  return {
    state: 'accepted',
    ...base,
    agent,
    task: input.task,
    origin: input.origin as 'tool' | 'host',
    background: input.background
  }
}

function parseStarted(
  input: Record<string, unknown>,
  base: ReceiptBase
): StartedReceipt | undefined {
  const runId = string(input.runId)
  if (!runId || typeof input.startedAt !== 'number') return undefined
  if (!Number.isFinite(input.startedAt)) return undefined
  const toolCallId = string(input.toolCallId)
  return {
    state: 'started',
    ...base,
    runId,
    startedAt: input.startedAt,
    ...(toolCallId ? { toolCallId } : {})
  }
}

function parseReported(
  input: Record<string, unknown>,
  base: ReceiptBase
): ReportedReceipt | undefined {
  const runId = string(input.runId)
  return runId ? { state: 'reported', ...base, runId } : undefined
}

function normalizeCancelReason(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.replace(/\s+/g, ' ').trim()
  if (!trimmed) return undefined
  return trimmed.length > MAX_CANCEL_REASON_CHARS
    ? `${trimmed.slice(0, MAX_CANCEL_REASON_CHARS - 1)}…`
    : trimmed
}

function cancelAttributionFields(
  status: unknown,
  rawActor: unknown,
  rawReason: unknown
): Pick<TerminalReceipt, 'cancelActor' | 'cancelReason'> {
  if (status !== 'cancelled') return {}
  const cancelActor = isAgentRunCancelActor(rawActor) ? rawActor : undefined
  const cancelReason = normalizeCancelReason(rawReason)
  return {
    ...(cancelActor ? { cancelActor } : {}),
    ...(cancelReason ? { cancelReason } : {})
  }
}

function parseTerminal(
  input: Record<string, unknown>,
  base: ReceiptBase
): TerminalReceipt | undefined {
  const status = input.status
  if (status !== 'done' && status !== 'error' && status !== 'cancelled' && status !== 'unknown') {
    return undefined
  }
  const parsed: TerminalReceipt = {
    ...(input as unknown as TerminalReceipt),
    ...base,
    state: 'terminal',
    status
  }
  delete parsed.cancelActor
  delete parsed.cancelReason
  return {
    ...parsed,
    ...cancelAttributionFields(status, input.cancelActor, input.cancelReason)
  }
}

function parseReceipt(value: unknown): AgentRunReceipt | undefined {
  const input = record(value)
  if (!input) return undefined
  const state = string(input.state)
  const requestId = string(input.requestId)
  const at = string(input.at)
  if (!requestId || !at) return undefined
  const base = { requestId, at }
  if (state === 'accepted') return parseAccepted(input, base)
  if (state === 'started') return parseStarted(input, base)
  if (state === 'reported') return parseReported(input, base)
  return state === 'terminal' ? parseTerminal(input, base) : undefined
}

function receiptRunId(receipt: AgentRunReceipt): string | undefined {
  return receipt.state === 'accepted' ? undefined : receipt.runId
}

function runIdSequence(runId: string): number | undefined {
  const match = /^run_(\d+)$/.exec(runId)
  if (!match) return undefined
  const sequence = Number(match[1])
  return Number.isSafeInteger(sequence) ? sequence : undefined
}

function applyIndexedReceipt(
  state: ReceiptState,
  receipt: Exclude<AgentRunReceipt, AcceptedReceipt>,
  runs: Map<string, ReceiptState>
): void {
  if (receipt.state === 'started') {
    // A pre-fix journal may reuse run_1 after a restart under a different request.
    // Keep accepting it; the run index points at the latest start for that id.
    if (state.started || state.terminal) {
      throw new Error('agent-run receipt repeats a child start')
    }
    state.started = receipt
    runs.set(receipt.runId, state)
    return
  }
  if (receipt.state === 'terminal') {
    if (state.terminal) throw new Error('agent-run receipt repeats a terminal state')
    state.terminal = receipt
    return
  }
  if (!state.started || state.started.runId !== receipt.runId || state.reported) {
    throw new Error('agent-run reported receipt is unmatched')
  }
  state.reported = receipt
}

function indexReceipts(receipts: readonly AgentRunReceipt[]): SessionReceipts {
  const requests = new Map<string, ReceiptState>()
  const runs = new Map<string, ReceiptState>()
  const usedRunIds = new Set<string>()
  let sequence = 0
  for (const receipt of receipts) {
    const runId = receiptRunId(receipt)
    if (runId) {
      usedRunIds.add(runId)
      const candidate = runIdSequence(runId)
      if (candidate !== undefined && candidate > sequence) sequence = candidate
    }
    if (receipt.state === 'accepted') {
      if (requests.has(receipt.requestId)) throw new Error('agent-run receipt repeats requestId')
      requests.set(receipt.requestId, { accepted: receipt })
      continue
    }
    const state = requests.get(receipt.requestId)
    if (!state) throw new Error('agent-run receipt has no accepted request')
    applyIndexedReceipt(state, receipt, runs)
  }
  return {
    requests,
    runs,
    assigned: new Map(),
    usedRunIds,
    sequence,
    tail: Promise.resolve()
  }
}

async function append(path: string, receipt: AgentRunReceipt): Promise<void> {
  const content = `${JSON.stringify(receipt)}\n`
  if (Buffer.byteLength(content, 'utf8') > MAX_RECEIPT_BYTES) {
    throw new Error('agent-run receipt exceeds its size limit')
  }
  const handle = await open(path, 'a', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await chmod(path, 0o600)
}

async function readReceipts(path: string): Promise<AgentRunReceipt[]> {
  let content = ''
  try {
    content = await readFile(path, 'utf8')
  } catch (error) {
    if (record(error)?.code === 'ENOENT') return []
    throw error
  }
  const complete = content.endsWith('\n')
  const lines = content.split('\n')
  if (complete) lines.pop()
  const receipts: AgentRunReceipt[] = []
  for (const [index, line] of lines.entries()) {
    if (!line) continue
    const receipt = (() => {
      try {
        return parseReceipt(JSON.parse(line))
      } catch {
        return undefined
      }
    })()
    if (!receipt && !complete && index === lines.length - 1) break
    if (!receipt) throw new Error(`agent-run receipt ${index + 1} is corrupt`)
    if (Buffer.byteLength(line, 'utf8') > MAX_RECEIPT_BYTES) {
      throw new Error(`agent-run receipt ${index + 1} exceeds its size limit`)
    }
    receipts.push(receipt)
  }
  return receipts
}

async function repairTail(path: string): Promise<void> {
  let content: Buffer
  try {
    content = await readFile(path)
  } catch (error) {
    if (record(error)?.code === 'ENOENT') return
    throw error
  }
  if (content.length === 0 || content[content.length - 1] === 0x0a) return
  const lastNewline = content.lastIndexOf(0x0a)
  const handle = await open(path, 'r+')
  try {
    await handle.truncate(lastNewline + 1)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

function terminalReceipt(
  requestId: string,
  snapshot: AgentRunSnapshot,
  includeRunId = true
): TerminalReceipt {
  return {
    state: 'terminal',
    requestId,
    ...(includeRunId ? { runId: snapshot.id } : {}),
    status: snapshot.state as TerminalReceipt['status'],
    ...(snapshot.completedAt === undefined ? {} : { completedAt: snapshot.completedAt }),
    ...(snapshot.toolCalls === undefined ? {} : { toolCalls: snapshot.toolCalls }),
    ...(snapshot.report
      ? { report: truncateUtf8Bytes(snapshot.report, MAX_RECEIPT_REPORT_BYTES) }
      : {}),
    ...(snapshot.reportStatus ? { reportStatus: snapshot.reportStatus } : {}),
    ...(snapshot.missingInputs?.length
      ? {
          missingInputs: snapshot.missingInputs
            .slice(0, 32)
            .map((item) => truncateUtf8Bytes(item, 256))
        }
      : {}),
    ...(snapshot.error
      ? { error: truncateUtf8Bytes(snapshot.error, MAX_RECEIPT_ERROR_BYTES) }
      : {}),
    ...cancelAttributionFields(snapshot.state, snapshot.cancelActor, snapshot.cancelReason),
    ...(snapshot.lastStep
      ? { lastStep: truncateUtf8Bytes(snapshot.lastStep, MAX_RECEIPT_LAST_STEP_BYTES) }
      : {}),
    ...(snapshot.reported ? { reported: true } : {}),
    at: new Date().toISOString()
  }
}

function firstDefined<T>(...values: Array<T | undefined>): T | undefined {
  return values.find((value) => value !== undefined)
}

function optional<T>(key: string, value: T | undefined): Record<string, T> {
  return value === undefined ? {} : { [key]: value }
}

function currentState(
  live: AgentRunSnapshot | undefined,
  terminal: TerminalReceipt | undefined,
  started: StartedReceipt | undefined
): AgentRunSnapshotDto['state'] {
  if (live) return live.state
  if (terminal) return terminal.status
  return started ? 'started' : 'accepted'
}

function timingFields(
  live: AgentRunSnapshot | undefined,
  started: StartedReceipt | undefined,
  terminal: TerminalReceipt | undefined
): Record<string, unknown> {
  return {
    ...optional('startedAt', firstDefined(live?.startedAt, started?.startedAt)),
    ...optional('completedAt', firstDefined(live?.completedAt, terminal?.completedAt))
  }
}

function resolvedCancelAttribution(
  live: AgentRunSnapshot | undefined,
  terminal: TerminalReceipt | undefined
): Pick<TerminalReceipt, 'cancelActor' | 'cancelReason'> {
  return cancelAttributionFields(
    live ? live.state : terminal?.status,
    firstDefined(live?.cancelActor, terminal?.cancelActor),
    firstDefined(live?.cancelReason, terminal?.cancelReason)
  )
}

function outcomeReportFields(
  live: AgentRunSnapshot | undefined,
  terminal: TerminalReceipt | undefined
): Record<string, unknown> {
  const missingInputs = firstDefined(live?.missingInputs, terminal?.missingInputs)
  return {
    ...optional('toolCalls', firstDefined(live?.toolCalls, terminal?.toolCalls)),
    ...optional('report', firstDefined(live?.report, terminal?.report)),
    ...optional('reportStatus', firstDefined(live?.reportStatus, terminal?.reportStatus)),
    ...optional('missingInputs', missingInputs ? [...missingInputs] : undefined)
  }
}

function outcomeFields(
  live: AgentRunSnapshot | undefined,
  terminal: TerminalReceipt | undefined
): Record<string, unknown> {
  const recentSteps = live?.recentSteps?.length
    ? live.recentSteps.map((step) => ({ ...step }))
    : undefined
  return {
    ...outcomeReportFields(live, terminal),
    ...optional('error', firstDefined(live?.error, terminal?.error)),
    ...resolvedCancelAttribution(live, terminal),
    ...optional('lastStep', firstDefined(live?.lastStep, terminal?.lastStep)),
    ...optional('recentSteps', recentSteps)
  }
}

function bookkeepingFields(
  state: ReceiptState,
  live: AgentRunSnapshot | undefined,
  started: StartedReceipt | undefined,
  terminal: TerminalReceipt | undefined
): Record<string, unknown> {
  const reported = live?.reported || terminal?.reported || state.reported ? true : undefined
  return {
    ...optional('reported', reported),
    ...optional('toolCallId', firstDefined(live?.toolCallId, started?.toolCallId))
  }
}

function view(state: ReceiptState, live?: AgentRunSnapshot): AgentRunSnapshotDto {
  const terminal = state.terminal
  const started = state.started
  const runId = firstDefined(live?.id, started?.runId, terminal?.runId)
  return {
    requestId: state.accepted.requestId,
    ...optional('runId', runId),
    agent: state.accepted.agent,
    task: state.accepted.task,
    state: currentState(live, terminal, started),
    origin: state.accepted.origin,
    background: state.accepted.background,
    acceptedAt: state.accepted.at,
    ...timingFields(live, started, terminal),
    ...outcomeFields(live, terminal),
    ...bookkeepingFields(state, live, started, terminal)
  } as AgentRunSnapshotDto
}

export class KernelAgentRunReceiptStore {
  private readonly sessions = new Map<string, SessionReceipts>()
  private readonly opening = new Map<string, Promise<void>>()

  constructor(private readonly agentDir: string) {}

  async openSession(sessionId: string, directory?: string): Promise<void> {
    if (this.sessions.has(sessionId)) return
    const inflight = this.opening.get(sessionId)
    if (inflight) {
      await inflight
      return
    }
    const task = this.openSessionOnce(sessionId, directory).finally(() => {
      if (this.opening.get(sessionId) === task) this.opening.delete(sessionId)
    })
    this.opening.set(sessionId, task)
    await task
  }

  private async openSessionOnce(sessionId: string, directory?: string): Promise<void> {
    if (this.sessions.has(sessionId)) return
    const path = directory ? join(directory, RECEIPT_FILE) : undefined
    if (path) {
      const handle = await open(path, 'a', 0o600)
      await handle.sync()
      await handle.close()
      await chmod(path, 0o600)
      await repairTail(path)
    }
    const session = indexReceipts(path ? await readReceipts(path) : [])
    session.path = path
    this.sessions.set(sessionId, session)
    for (const state of session.requests.values()) {
      if (state.terminal) continue
      const terminal: TerminalReceipt = {
        state: 'terminal',
        requestId: state.accepted.requestId,
        ...(state.started ? { runId: state.started.runId } : {}),
        status: 'unknown',
        error: 'kernel exited before the child reached a proven terminal state',
        at: new Date().toISOString()
      }
      await this.append(session, terminal)
      state.terminal = terminal
    }
  }

  /** Continues this session's run_N sequence past every id already in its journal. */
  nextRunId(sessionId: string): string {
    const session = this.require(sessionId)
    let runId: string
    do {
      runId = `run_${++session.sequence}`
    } while (session.usedRunIds.has(runId))
    session.usedRunIds.add(runId)
    return runId
  }

  private require(sessionId: string): SessionReceipts {
    const session = this.sessions.get(sessionId)
    if (!session) throw new Error(`Agent-run receipts are unavailable for session ${sessionId}`)
    return session
  }

  private async append(session: SessionReceipts, receipt: AgentRunReceipt): Promise<void> {
    if (!session.path) return
    const operation = session.tail.then(() => append(session.path!, receipt))
    session.tail = operation.catch(() => undefined)
    await operation
  }

  async accept(sessionId: string, runId: string, input: AgentLaunchInput): Promise<void> {
    const session = this.require(sessionId)
    const requestId = input.requestId?.trim() || randomUUID()
    if (Buffer.byteLength(requestId, 'utf8') > MAX_REQUEST_ID_BYTES) {
      throw makeProtocolError('INVALID_PARAMS', 'agentRuns.start requestId is too long.')
    }
    const duplicate = session.requests.get(requestId)
    if (duplicate) {
      throw makeProtocolError(
        'DUPLICATE_REQUEST',
        'The agent-run request was already accepted.',
        view(duplicate)
      )
    }
    const receipt: AcceptedReceipt = {
      state: 'accepted',
      requestId,
      agent: truncateUtf8Bytes(input.agent, MAX_REQUEST_ID_BYTES),
      task: truncateUtf8Bytes(input.task, MAX_RECEIPT_TASK_BYTES),
      origin: input.origin ?? 'tool',
      background: input.background,
      at: new Date().toISOString()
    }
    await this.append(session, receipt)
    session.requests.set(requestId, { accepted: receipt })
    session.assigned.set(runId, requestId)
    session.usedRunIds.add(runId)
    pauseKernelTestPoint('agent-accepted', this.agentDir)
  }

  async started(sessionId: string, runId: string, snapshot: AgentRunSnapshot): Promise<void> {
    const session = this.require(sessionId)
    const requestId = session.assigned.get(runId)
    const state = requestId ? session.requests.get(requestId) : undefined
    if (!requestId || !state || state.terminal) throw new Error('agent-run acceptance is missing')
    const receipt: StartedReceipt = {
      state: 'started',
      requestId,
      runId,
      startedAt: snapshot.startedAt,
      ...(snapshot.toolCallId ? { toolCallId: snapshot.toolCallId } : {}),
      at: new Date().toISOString()
    }
    await this.append(session, receipt)
    state.started = receipt
    session.runs.set(runId, state)
    session.usedRunIds.add(runId)
    pauseKernelTestPoint('agent-started', this.agentDir)
  }

  async unknown(sessionId: string, runId: string, error: unknown): Promise<void> {
    const session = this.sessions.get(sessionId)
    const requestId = session?.assigned.get(runId)
    const state = requestId ? session?.requests.get(requestId) : undefined
    if (!session || !requestId || !state || state.terminal) return
    const receipt: TerminalReceipt = {
      state: 'terminal',
      requestId,
      ...(state.started ? { runId } : {}),
      status: 'unknown',
      error: truncateUtf8Bytes(
        error instanceof Error ? error.message : 'child registration failed',
        MAX_RECEIPT_ERROR_BYTES
      ),
      at: new Date().toISOString()
    }
    await this.append(session, receipt)
    state.terminal = receipt
  }

  async finish(sessionId: string, snapshot: AgentRunSnapshot): Promise<AgentRunSnapshotDto | null> {
    const session = this.require(sessionId)
    const assignedRequestId = session.assigned.get(snapshot.id)
    const state =
      session.runs.get(snapshot.id) ??
      (assignedRequestId ? session.requests.get(assignedRequestId) : undefined)
    if (!state) return null
    state.finishing ??= (async () => {
      if (state.terminal) return
      const receipt = terminalReceipt(state.accepted.requestId, snapshot, Boolean(state.started))
      await this.append(session, receipt)
      state.terminal = receipt
    })().catch((error) => {
      state.finishing = undefined
      throw error
    })
    await state.finishing
    return view(state, snapshot)
  }

  async reported(sessionId: string, runId: string): Promise<AgentRunSnapshotDto | null> {
    const session = this.require(sessionId)
    const state = session.runs.get(runId)
    if (!state?.started) return null
    state.reporting ??= (async () => {
      if (state.reported) return
      const receipt: ReportedReceipt = {
        state: 'reported',
        requestId: state.accepted.requestId,
        runId,
        at: new Date().toISOString()
      }
      await this.append(session, receipt)
      state.reported = receipt
    })()
    await state.reporting
    return view(state)
  }

  getByRequest(sessionId: string, requestId: string): AgentRunSnapshotDto | undefined {
    const state = this.require(sessionId).requests.get(requestId)
    return state ? view(state) : undefined
  }

  getByRun(
    sessionId: string,
    runId: string,
    live?: AgentRunSnapshot
  ): AgentRunSnapshotDto | undefined {
    const state = this.require(sessionId).runs.get(runId)
    return state ? view(state, live) : undefined
  }

  list(sessionId: string, live: readonly AgentRunSnapshot[] = []): AgentRunSnapshotDto[] {
    const session = this.require(sessionId)
    const liveRuns = new Map(live.map((run) => [run.id, run]))
    return [...session.requests.values()].map((state) =>
      view(state, state.started ? liveRuns.get(state.started.runId) : undefined)
    )
  }

  /** A request is settled when this journal never accepted it or holds its terminal state. */
  requestSettled(sessionId: string, requestId: string): boolean {
    const state = this.sessions.get(sessionId)?.requests.get(requestId)
    return this.sessions.has(sessionId) && (!state || Boolean(state.terminal))
  }

  /** Only the matching child's observed terminal receipt can confirm a stop. */
  childSettled(sessionId: string, requestId: string, runId: string): boolean {
    const terminal = this.sessions.get(sessionId)?.requests.get(requestId)?.terminal
    return !!terminal && terminal.runId === runId && terminal.status !== 'unknown'
  }

  hasUnfinished(sessionId: string): boolean {
    return [...this.require(sessionId).requests.values()].some((state) => !state.terminal)
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) return
    await session.tail
    this.sessions.delete(sessionId)
  }

  async flush(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => session.tail))
  }
}
