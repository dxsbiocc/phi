import { readFileSync, statSync } from 'node:fs'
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
  readonly mtimeMs: number
  readonly size: number
  readonly runs: readonly ColdKernelChildRun[]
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

function parseSessionAgentRuns(content: string): readonly ColdKernelChildRun[] {
  const runs = new Map<string, MutableSessionAgentRun>()
  for (const line of content.split('\n')) {
    if (!line || !line.includes('"agent_execution_')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const event = record(parsed)
    if (event) applySessionAgentEvent(runs, event)
  }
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

function cacheSessionAgentRuns(path: string, entry: SessionAgentRunCacheEntry): void {
  if (sessionAgentRunCache.size >= MAX_SESSION_CACHE_ENTRIES && !sessionAgentRunCache.has(path)) {
    const oldestKey = sessionAgentRunCache.keys().next().value
    if (oldestKey !== undefined) sessionAgentRunCache.delete(oldestKey)
  }
  sessionAgentRunCache.set(path, entry)
}

/**
 * Cold recovery for remote SSH kernel sessions whose remote agent-runs.jsonl lives on the SSH host.
 * Reads the locally mirrored `agent_execution_*` lifecycle events from the Phi session's
 * `messages.jsonl` with an mtime+size cache so polling stays O(1) when unchanged.
 */
export function readColdSessionAgentRuns(
  sessionId: string,
  options: { agentDir: string; messageCount?: number }
): readonly ColdKernelChildRun[] {
  if (options.messageCount === 0 || !SAFE_SESSION_ID_PATTERN.test(sessionId)) return []
  const path = join(options.agentDir, 'sessions', sessionId, SESSION_MESSAGES_FILE)
  let stats: { mtimeMs: number; size: number }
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
  if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) {
    return cached.runs
  }
  const runs = parseSessionAgentRuns(readFileSync(path, 'utf8'))
  cacheSessionAgentRuns(path, { mtimeMs: stats.mtimeMs, size: stats.size, runs })
  return runs
}
