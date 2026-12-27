import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type { KernelLocalRuntimeRef } from './runtime-reference'

const MAX_RECEIPT_BYTES = 64 * 1024
const STREAM_CHUNK_BYTES = 64 * 1024
const MAX_AGENT_EVENT_LINE_BYTES = 256 * 1024
const KERNEL_RECEIPT_FILE = 'agent-runs.jsonl'
const SESSION_MESSAGES_FILE = 'messages.jsonl'
const MAX_SESSION_CACHE_ENTRIES = 500
const SAFE_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/
const AGENT_EXECUTION_NEEDLE = Buffer.from('"agent_execution_')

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

function agentIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 256 &&
    !Array.from(value).some(
      (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
    )
  )
}

function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Buffer.byteLength(value, 'utf8') <= 256 &&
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
        !agentIdentifier(receipt.agent) ||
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

interface KernelReceiptCacheEntry {
  readonly ino: number
  readonly mtimeMs: number
  readonly size: number
  readonly sorted: readonly ColdKernelChildRun[]
}

const kernelReceiptCache = new Map<string, KernelReceiptCacheEntry>()

function touchLruCache<K, V>(cache: Map<K, V>, key: K, value: V, maxEntries: number): void {
  cache.delete(key)
  if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value
    if (oldestKey !== undefined) cache.delete(oldestKey)
  }
  cache.set(key, value)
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
  let stats: { ino: number; mtimeMs: number; size: number }
  try {
    stats = statSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      kernelReceiptCache.delete(path)
      return []
    }
    throw error
  }
  const cached = kernelReceiptCache.get(path)
  if (
    cached &&
    cached.ino === stats.ino &&
    cached.size === stats.size &&
    cached.mtimeMs === stats.mtimeMs
  ) {
    touchLruCache(kernelReceiptCache, path, cached, MAX_SESSION_CACHE_ENTRIES)
    return cached.sorted
  }
  let content: string
  try {
    content = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      kernelReceiptCache.delete(path)
      return []
    }
    throw error
  }
  const sorted = [...parseReceipts(content).values()]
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
  touchLruCache(
    kernelReceiptCache,
    path,
    { ino: stats.ino, mtimeMs: stats.mtimeMs, size: stats.size, sorted },
    MAX_SESSION_CACHE_ENTRIES
  )
  return sorted
}

interface SessionAgentRunCacheEntry {
  readonly ino: number
  readonly mtimeMs: number
  readonly size: number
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
): boolean {
  const toolCallId = nonEmptyText(event.toolCallId)
  if (!toolCallId) return false
  if (event.type === 'agent_execution_started') {
    applySessionAgentStarted(runs, toolCallId, event)
    return true
  }
  const current = runs.get(toolCallId)
  if (!current) return false
  if (event.type === 'agent_execution_background') {
    applySessionAgentBackground(current, event)
    return true
  }
  if (event.type === 'agent_execution_completed') {
    applySessionAgentCompleted(current, event)
    return true
  }
  return false
}

function applySessionAgentLineBuffer(
  runs: Map<string, MutableSessionAgentRun>,
  lineBuf: Buffer
): boolean {
  if (lineBuf.length === 0 || lineBuf.indexOf(AGENT_EXECUTION_NEEDLE) < 0) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(lineBuf.toString('utf8'))
  } catch {
    return false
  }
  const event = record(parsed)
  return event ? applySessionAgentEvent(runs, event) : false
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

interface ChunkScanState {
  carryParts: Buffer[]
  carryBytes: number
  skippingOversizedLine: boolean
  skippedLineBytes: number
  bytesConsumed: number
  mutated: boolean
}

function resetLineCarry(state: ChunkScanState): void {
  state.carryParts = []
  state.carryBytes = 0
  state.skippingOversizedLine = false
  state.skippedLineBytes = 0
}

function consumeChunkLines(
  slice: Buffer,
  state: ChunkScanState,
  runs: Map<string, MutableSessionAgentRun>
): void {
  let lineStart = 0
  while (lineStart < slice.length) {
    const nl = slice.indexOf(0x0a, lineStart)
    if (nl < 0) break
    const segment = slice.subarray(lineStart, nl)
    if (state.skippingOversizedLine) {
      state.bytesConsumed += state.skippedLineBytes + segment.length + 1
      resetLineCarry(state)
    } else {
      const lineBuf =
        state.carryParts.length > 0 ? Buffer.concat([...state.carryParts, segment]) : segment
      state.bytesConsumed += lineBuf.length + 1
      resetLineCarry(state)
      if (applySessionAgentLineBuffer(runs, lineBuf)) state.mutated = true
    }
    lineStart = nl + 1
  }
  if (lineStart >= slice.length) return
  const tail = slice.subarray(lineStart)
  if (state.skippingOversizedLine) {
    state.skippedLineBytes += tail.length
    return
  }
  if (state.carryBytes + tail.length > MAX_AGENT_EVENT_LINE_BYTES) {
    // Lifecycle events are tiny; drop oversized lines (e.g. base64 images) in O(1) memory.
    state.skippedLineBytes = state.carryBytes + tail.length
    state.carryParts = []
    state.carryBytes = 0
    state.skippingOversizedLine = true
    return
  }
  state.carryParts.push(Buffer.from(tail))
  state.carryBytes += tail.length
}

/**
 * Streams complete `\n`-terminated lines from `offset` in fixed 64KB chunks,
 * scanning for `AGENT_EXECUTION_NEEDLE` at the raw Buffer level so non-matching
 * lines (user/assistant text, thinking, base64 images) are never UTF-8 decoded
 * and oversized single lines never cause quadratic copying or heap spikes.
 */
function scanSessionAgentLines(
  path: string,
  startOffset: number,
  maxBytes: number,
  runs: Map<string, MutableSessionAgentRun>
): { bytesConsumed: number; mutated: boolean } {
  if (maxBytes <= 0) return { bytesConsumed: 0, mutated: false }
  const fd = openSync(path, 'r')
  try {
    const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, maxBytes))
    let readOffset = startOffset
    let remaining = maxBytes
    const state: ChunkScanState = {
      carryParts: [],
      carryBytes: 0,
      skippingOversizedLine: false,
      skippedLineBytes: 0,
      bytesConsumed: 0,
      mutated: false
    }
    while (remaining > 0) {
      const bytesRead = readSync(fd, chunk, 0, Math.min(chunk.length, remaining), readOffset)
      if (bytesRead <= 0) break
      readOffset += bytesRead
      remaining -= bytesRead
      consumeChunkLines(chunk.subarray(0, bytesRead), state, runs)
    }
    if (state.carryParts.length > 0 && !state.skippingOversizedLine) {
      const tailBuf =
        state.carryParts.length === 1 ? state.carryParts[0] : Buffer.concat(state.carryParts)
      if (applySessionAgentLineBuffer(runs, tailBuf)) {
        state.bytesConsumed += tailBuf.length
        state.mutated = true
      }
    }
    return { bytesConsumed: state.bytesConsumed, mutated: state.mutated }
  } finally {
    closeSync(fd)
  }
}

/**
 * Cold recovery for remote SSH kernel sessions whose remote agent-runs.jsonl lives on the SSH host.
 * Reads locally mirrored `agent_execution_*` lifecycle events from the Phi session's `messages.jsonl`
 * using an incremental byte-offset chunked scanner so active growing sessions stay O(delta) per poll.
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
    cached.size === stats.size &&
    cached.mtimeMs === stats.mtimeMs
  ) {
    touchLruCache(sessionAgentRunCache, path, cached, MAX_SESSION_CACHE_ENTRIES)
    return cached.sorted
  }
  if (
    cached &&
    cached.ino === stats.ino &&
    stats.size >= cached.size &&
    stats.size > cached.offset
  ) {
    const { bytesConsumed, mutated } = scanSessionAgentLines(
      path,
      cached.offset,
      stats.size - cached.offset,
      cached.runs
    )
    const sorted = mutated ? finalizeSessionAgentRuns(cached.runs) : cached.sorted
    touchLruCache(
      sessionAgentRunCache,
      path,
      {
        ino: stats.ino,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        offset: cached.offset + bytesConsumed,
        runs: cached.runs,
        sorted
      },
      MAX_SESSION_CACHE_ENTRIES
    )
    return sorted
  }
  const runs = new Map<string, MutableSessionAgentRun>()
  const { bytesConsumed } = scanSessionAgentLines(path, 0, stats.size, runs)
  const sorted = finalizeSessionAgentRuns(runs)
  touchLruCache(
    sessionAgentRunCache,
    path,
    {
      ino: stats.ino,
      mtimeMs: stats.mtimeMs,
      size: stats.size,
      offset: bytesConsumed,
      runs,
      sorted
    },
    MAX_SESSION_CACHE_ENTRIES
  )
  return sorted
}
