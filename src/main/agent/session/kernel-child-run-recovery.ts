import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type { KernelLocalRuntimeRef } from './runtime-reference'

const MAX_RECEIPT_BYTES = 64 * 1024
const KERNEL_RECEIPT_FILE = 'agent-runs.jsonl'
const SESSION_MESSAGES_FILE = 'messages.jsonl'
const MAX_SESSION_CACHE_ENTRIES = 500
const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export interface ColdKernelChildRun {
  readonly id: string
  readonly agent: string
  readonly task: string
  readonly background: boolean
  readonly status: 'completed' | 'failed' | 'aborted' | 'interrupted'
  readonly startedAt: number
  readonly completedAt?: number
  readonly toolCallId?: string
  readonly toolCalls?: number
}

interface AcceptedReceipt {
  readonly requestId: string
  readonly agent: string
  readonly task: string
  readonly background: boolean
}

interface StartedReceipt {
  readonly requestId: string
  readonly runId: string
  readonly startedAt: number
}

interface TerminalReceipt {
  readonly requestId: string
  readonly runId?: string
  readonly status: 'done' | 'error' | 'cancelled' | 'unknown'
  readonly completedAt?: number
}

interface ReceiptState {
  accepted: AcceptedReceipt
  started?: StartedReceipt
  terminal?: TerminalReceipt
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    !Array.from(value).some(
      (character) => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127
    )
  )
}

function time(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function text(value: unknown): value is string {
  return typeof value === 'string'
}

function invalid(): never {
  throw new Error('Invalid kernel agent-run receipt')
}

// eslint-disable-next-line complexity -- Mirrors the kernel receipt journal's strict state machine.
function parseReceipts(content: string): Map<string, ReceiptState> {
  const complete = content.endsWith('\n')
  const lines = content.split('\n')
  if (complete) lines.pop()
  const states = new Map<string, ReceiptState>()
  for (const [index, line] of lines.entries()) {
    if (!line) continue
    if (Buffer.byteLength(line, 'utf8') > MAX_RECEIPT_BYTES) invalid()
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      if (!complete && index === lines.length - 1) break
      invalid()
    }
    const receipt = record(value)
    const state = receipt?.state
    const requestId = receipt?.requestId
    if (!receipt || !identifier(requestId) || !time(Date.parse(String(receipt.at)))) invalid()
    if (state === 'accepted') {
      if (
        states.has(requestId) ||
        !identifier(receipt.agent) ||
        !text(receipt.task) ||
        (receipt.origin !== 'tool' && receipt.origin !== 'host') ||
        typeof receipt.background !== 'boolean'
      )
        invalid()
      states.set(requestId, {
        accepted: {
          requestId,
          agent: receipt.agent,
          task: receipt.task,
          background: receipt.background
        }
      })
      continue
    }
    const current = states.get(requestId)
    if (!current) invalid()
    if (state === 'started') {
      if (
        current.started ||
        current.terminal ||
        !identifier(receipt.runId) ||
        !time(receipt.startedAt)
      )
        invalid()
      current.started = {
        requestId,
        runId: receipt.runId,
        startedAt: receipt.startedAt
      }
      continue
    }
    if (state === 'terminal') {
      if (current.terminal) invalid()
      const status = receipt.status
      if (status !== 'done' && status !== 'error' && status !== 'cancelled' && status !== 'unknown')
        invalid()
      if (
        (receipt.runId !== undefined && !identifier(receipt.runId)) ||
        (receipt.completedAt !== undefined && !time(receipt.completedAt)) ||
        (current.started && receipt.runId !== undefined && receipt.runId !== current.started.runId)
      )
        invalid()
      current.terminal = {
        requestId,
        ...(receipt.runId === undefined ? {} : { runId: receipt.runId }),
        status,
        ...(receipt.completedAt === undefined ? {} : { completedAt: receipt.completedAt })
      }
      continue
    }
    if (state !== 'reported' || !identifier(receipt.runId)) invalid()
  }
  return states
}

function coldStatus(status: TerminalReceipt['status'] | undefined): ColdKernelChildRun['status'] {
  if (status === 'done') return 'completed'
  if (status === 'error') return 'failed'
  if (status === 'cancelled') return 'aborted'
  return 'interrupted'
}

/** Kernel sessions persist one fsynced receipt journal per kernel session, not per Phi manifest. */
export function readColdKernelChildRuns(
  reference: KernelLocalRuntimeRef
): readonly ColdKernelChildRun[] {
  const path = join(
    reference.host.agentDir,
    'phi-kernel',
    'sessions',
    reference.kernelSessionId,
    KERNEL_RECEIPT_FILE
  )
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  return [...parseReceipts(content).values()]
    .flatMap((state): ColdKernelChildRun[] => {
      if (!state.started) return []
      return [
        {
          id: state.started.runId,
          agent: state.accepted.agent,
          task: state.accepted.task,
          background: state.accepted.background,
          status: coldStatus(state.terminal?.status),
          startedAt: state.started.startedAt,
          ...(state.terminal?.completedAt === undefined
            ? {}
            : { completedAt: state.terminal.completedAt })
        }
      ]
    })
    .sort((left, right) => left.startedAt - right.startedAt)
}

interface SessionAgentRunCacheEntry {
  readonly ino: number
  readonly mtimeMs: number
  readonly offset: number
  readonly runs: Map<string, MutableSessionAgentRun>
  readonly sorted: readonly ColdKernelChildRun[]
}

interface MutableSessionAgentRun {
  readonly toolCallId: string
  agentRunId?: string
  agent: string
  task: string
  background: boolean
  startedAt: number
  completedAt?: number
  status?: ColdKernelChildRun['status']
  toolCalls?: number
}

const sessionAgentRunCache = new Map<string, SessionAgentRunCacheEntry>()

function parseIsoTimeMs(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function nonEmptyText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined
}

function completedRunStatus(event: Record<string, unknown>): ColdKernelChildRun['status'] {
  if (event.error === 'app_restarted') return 'interrupted'
  if (event.cancelled === true) return 'aborted'
  if (event.isError === true) return 'failed'
  return 'completed'
}

function applySessionAgentStarted(
  runs: Map<string, MutableSessionAgentRun>,
  toolCallId: string,
  event: Record<string, unknown>
): void {
  const startedAt = parseIsoTimeMs(event.createdAt)
  if (startedAt === undefined) return
  const entry = runs.get(toolCallId) ?? {
    toolCallId,
    agent: 'Agent',
    task: '',
    background: false,
    startedAt
  }
  entry.startedAt = startedAt
  entry.background = entry.background || event.background === true
  const agentRunId = nonEmptyText(event.agentRunId)
  if (agentRunId) entry.agentRunId = agentRunId
  const agentName = nonEmptyText(event.agentName)
  if (agentName) entry.agent = agentName
  if (typeof event.task === 'string') entry.task = event.task
  runs.set(toolCallId, entry)
}

function applySessionAgentBackground(
  current: MutableSessionAgentRun,
  event: Record<string, unknown>
): void {
  current.background = true
  const agentRunId = nonEmptyText(event.agentRunId)
  if (agentRunId) current.agentRunId = agentRunId
  const agentName = nonEmptyText(event.agentName)
  if (agentName) current.agent = agentName
}

function applySessionAgentCompleted(
  current: MutableSessionAgentRun,
  event: Record<string, unknown>
): void {
  const agentRunId = nonEmptyText(event.agentRunId)
  if (agentRunId) current.agentRunId = agentRunId
  const agentName = nonEmptyText(event.agentName)
  if (agentName) current.agent = agentName
  const completedAt = parseIsoTimeMs(event.createdAt)
  if (completedAt !== undefined) current.completedAt = completedAt
  const toolCalls = nonNegativeInt(event.toolCalls)
  if (toolCalls !== undefined) current.toolCalls = toolCalls
  current.status = completedRunStatus(event)
}

function applySessionAgentEvent(
  runs: Map<string, MutableSessionAgentRun>,
  event: Record<string, unknown>
): void {
  const toolCallId = nonEmptyText(event.toolCallId)
  if (!toolCallId) return
  if (event.type === 'agent_execution_started') {
    applySessionAgentStarted(runs, toolCallId, event)
    return
  }
  const current = runs.get(toolCallId)
  if (!current) return
  if (event.type === 'agent_execution_background') {
    applySessionAgentBackground(current, event)
  } else if (event.type === 'agent_execution_completed') {
    applySessionAgentCompleted(current, event)
  }
}

function applySessionAgentLines(runs: Map<string, MutableSessionAgentRun>, chunk: string): boolean {
  let mutated = false
  for (const line of chunk.split('\n')) {
    if (!line || !line.includes('"agent_execution_')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const event = record(parsed)
    if (event) {
      applySessionAgentEvent(runs, event)
      mutated = true
    }
  }
  return mutated
}

function finalizeSessionAgentRuns(
  runs: ReadonlyMap<string, MutableSessionAgentRun>
): readonly ColdKernelChildRun[] {
  return [...runs.values()]
    .map((entry): ColdKernelChildRun => ({
      id: entry.agentRunId ?? entry.toolCallId,
      toolCallId: entry.toolCallId,
      agent: entry.agent,
      task: entry.task,
      background: entry.background,
      status: entry.status ?? 'interrupted',
      startedAt: entry.startedAt,
      ...(entry.completedAt !== undefined ? { completedAt: entry.completedAt } : {}),
      ...(entry.toolCalls !== undefined ? { toolCalls: entry.toolCalls } : {})
    }))
    .sort((left, right) => left.startedAt - right.startedAt)
}

function readCompleteLinesBuffer(
  path: string,
  offset: number,
  length: number
): { text: string; bytesConsumed: number } {
  if (length <= 0) return { text: '', bytesConsumed: 0 }
  const fd = openSync(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(length)
    let totalRead = 0
    while (totalRead < length) {
      const bytesRead = readSync(fd, buffer, totalRead, length - totalRead, offset + totalRead)
      if (bytesRead <= 0) break
      totalRead += bytesRead
    }
    const slice = buffer.subarray(0, totalRead)
    // Never advance past the last '\n' byte so multi-byte UTF-8 sequences at EOF are never split.
    const lastNewline = slice.lastIndexOf(0x0a)
    if (lastNewline < 0) return { text: '', bytesConsumed: 0 }
    const bytesConsumed = lastNewline + 1
    return { text: slice.subarray(0, bytesConsumed).toString('utf8'), bytesConsumed }
  } finally {
    closeSync(fd)
  }
}

function cacheSessionAgentRuns(path: string, entry: SessionAgentRunCacheEntry): void {
  if (sessionAgentRunCache.size >= MAX_SESSION_CACHE_ENTRIES && !sessionAgentRunCache.has(path)) {
    const oldestKey = sessionAgentRunCache.keys().next().value
    if (oldestKey !== undefined) sessionAgentRunCache.delete(oldestKey)
  }
  sessionAgentRunCache.set(path, entry)
}

/**
 * Cold recovery for remote SSH kernel sessions whose remote agent-runs.jsonl lives on the SSH host.
 * Reads locally mirrored `agent_execution_*` lifecycle events from the Phi session's `messages.jsonl`
 * using an incremental byte-offset tail cache so active growing sessions stay O(delta) per poll.
 */
export function readColdSessionAgentRuns(
  sessionId: string,
  options: { agentDir: string; messageCount?: number }
): readonly ColdKernelChildRun[] {
  if (options.messageCount === 0 || !SAFE_SESSION_ID_PATTERN.test(sessionId)) return []
  const path = join(options.agentDir, 'sessions', sessionId, SESSION_MESSAGES_FILE)
  let stats: { ino: number; mtimeMs: number; size: number }
  try {
    stats = statSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      sessionAgentRunCache.delete(path)
      return []
    }
    throw error
  }
  const cached = sessionAgentRunCache.get(path)
  if (
    cached &&
    cached.ino === stats.ino &&
    cached.offset === stats.size &&
    cached.mtimeMs === stats.mtimeMs
  ) {
    return cached.sorted
  }
  if (cached && cached.ino === stats.ino && stats.size > cached.offset) {
    const { text, bytesConsumed } = readCompleteLinesBuffer(
      path,
      cached.offset,
      stats.size - cached.offset
    )
    const mutated = bytesConsumed > 0 ? applySessionAgentLines(cached.runs, text) : false
    const sorted = mutated ? finalizeSessionAgentRuns(cached.runs) : cached.sorted
    cacheSessionAgentRuns(path, {
      ino: stats.ino,
      mtimeMs: stats.mtimeMs,
      offset: cached.offset + bytesConsumed,
      runs: cached.runs,
      sorted
    })
    return sorted
  }
  const runs = new Map<string, MutableSessionAgentRun>()
  const { text, bytesConsumed } = readCompleteLinesBuffer(path, 0, stats.size)
  if (bytesConsumed > 0) applySessionAgentLines(runs, text)
  const sorted = finalizeSessionAgentRuns(runs)
  cacheSessionAgentRuns(path, {
    ino: stats.ino,
    mtimeMs: stats.mtimeMs,
    offset: bytesConsumed,
    runs,
    sorted
  })
  return sorted
}
