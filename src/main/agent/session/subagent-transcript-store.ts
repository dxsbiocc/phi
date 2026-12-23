import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { isPhiEventType } from '../engine/events'
import type { PhiAgentEvent } from '../engine/types'
import { redactSensitiveText } from '../redaction'
import { extractAssistantMessageText, redactStructuredValue } from './message-text'
import { iterateSessionEventLog } from './session-event-log'
import {
  persistSessionEvent,
  type SessionEventPersistenceDeps,
  type SessionEventPersistenceRun
} from './session-event-persistence'
import {
  getSessionDir,
  persistToolOutput,
  type PersistedToolOutput,
  type SessionEventInput,
  type StoredSessionEvent
} from './session-store'

const SUBAGENTS_DIR = 'subagents'
const MESSAGES_FILE = 'messages.jsonl'
const MAX_CHILD_RUN_KEY_LENGTH = 4096
const MAX_LEGACY_DIR_KEY_LENGTH = 200
const LEGACY_SAFE_DIR_KEY_RE = /^[a-zA-Z0-9._:-]+$/
const HASHED_DIR_PREFIX = 'run-'
const DEFAULT_TOOL_OUTPUT_INLINE_LIMIT = 20000

export type StoredSubagentEvent = StoredSessionEvent & {
  seq: number
}

export type SubagentTranscriptListener = (event: Record<string, unknown>) => void

export interface OpenSubagentTranscriptResult {
  hasTranscript: boolean
  events: Record<string, unknown>[]
  inFlightEvents: Record<string, unknown>[]
  activeRun: boolean
  unsubscribe: () => void
}

export interface SubagentTranscriptStartInput {
  task: string
  runId?: string
  createdAt?: string
}

export interface SubagentTranscriptFinishInput {
  state: 'done' | 'error' | 'cancelled'
  error?: string
  durationMs?: number
  createdAt?: string
}

export interface SubagentTranscriptStoreOptions {
  toolOutputInlineLimit?: number
  agentDir?: string
  persistToolOutput?: (
    sessionId: string,
    input: {
      runId: string
      toolCallId: string
      output: string
      inlineLimit?: number
    }
  ) => PersistedToolOutput
}

interface ActiveSubagentRun {
  parentSessionId: string
  childRunKey: string
  messagesPath: string
  nextSeq: number
  persistenceRun: SessionEventPersistenceRun
  streamingTextBlocks: Map<number, string>
}

function nowIso(): string {
  return new Date().toISOString()
}

function validIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) return undefined
  return Number.isFinite(Date.parse(value)) ? value : undefined
}

function createdAtFromSummary(
  summary: Record<string, unknown>
): { createdAt: string } | Record<string, never> {
  const createdAt = validIsoTimestamp(summary.createdAt)
  return createdAt ? { createdAt } : {}
}

function withEventTimestamp(event: PhiAgentEvent): PhiAgentEvent {
  return validIsoTimestamp(event.createdAt) ? event : { ...event, createdAt: nowIso() }
}

function mapKey(parentSessionId: string, childRunKey: string): string {
  return JSON.stringify([parentSessionId, childRunKey])
}

function isLegacySafeDirKey(childRunKey: string): boolean {
  return (
    childRunKey.length > 0 &&
    childRunKey.length <= MAX_LEGACY_DIR_KEY_LENGTH &&
    childRunKey !== '.' &&
    childRunKey !== '..' &&
    !childRunKey.includes('..') &&
    LEGACY_SAFE_DIR_KEY_RE.test(childRunKey) &&
    (process.platform !== 'win32' || !childRunKey.includes(':'))
  )
}

/**
 * Validates logical `childRunKey` identity. Provider `toolCallId` values are opaque external
 * strings (e.g. OpenAI Responses API `call_...\nfc_...` or `call_...|fc_...`), so we only
 * reject empty, NUL-containing, or oversized keys; filesystem safety is enforced separately
 * by hashing into a fixed-format directory name.
 */
export function assertSafeChildRunKey(childRunKey: string): void {
  if (
    typeof childRunKey !== 'string' ||
    childRunKey.length === 0 ||
    childRunKey.length > MAX_CHILD_RUN_KEY_LENGTH ||
    childRunKey.includes('\0')
  ) {
    throw new Error('Invalid child run key')
  }
}

/** Maps any valid opaque `childRunKey` to a deterministic, OS-safe, collision-free folder name. */
export function subagentTranscriptDirName(childRunKey: string): string {
  assertSafeChildRunKey(childRunKey)
  const digest = createHash('sha256').update(childRunKey).digest('hex').slice(0, 32)
  return `${HASHED_DIR_PREFIX}${digest}`
}

function hasExactLegacyDirEntry(subagentsDir: string, dirName: string): boolean {
  try {
    return readdirSync(subagentsDir).includes(dirName)
  } catch {
    return false
  }
}

export function getSubagentTranscriptPath(
  parentSessionId: string,
  childRunKey: string,
  agentDir?: string
): string {
  assertSafeChildRunKey(childRunKey)
  const sessionDir = getSessionDir(parentSessionId, agentDir)
  const subagentsDir = join(sessionDir, SUBAGENTS_DIR)
  const hashedPath = join(subagentsDir, subagentTranscriptDirName(childRunKey), MESSAGES_FILE)
  if (existsSync(hashedPath)) return hashedPath
  if (isLegacySafeDirKey(childRunKey) && hasExactLegacyDirEntry(subagentsDir, childRunKey)) {
    const legacyPath = join(subagentsDir, childRunKey, MESSAGES_FILE)
    if (existsSync(legacyPath)) return legacyPath
  }
  return hashedPath
}

function createPersistenceRun(parentSessionId: string, runId: string): SessionEventPersistenceRun {
  return {
    phiSessionId: parentSessionId,
    runId,
    thinkingBlocks: new Map(),
    thinkingBlockStartedAtMs: new Map(),
    compactionReasons: new Map(),
    agentToolCallIds: new Set(),
    sdkToolCallIds: new Set(),
    browserSdkToolCallIds: new Set(),
    persistedToolCallIds: new Set(),
    pendingProviderToolCalls: new Map()
  }
}

function countPersistedEvents(messagesPath: string, parentSessionId: string): number {
  let maxSeq = 0
  let count = 0
  for (const event of iterateSessionEventLog(messagesPath, parentSessionId)) {
    count += 1
    const seq = (event as Partial<StoredSubagentEvent>).seq
    if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq > maxSeq) {
      maxSeq = seq
    }
  }
  return Math.max(maxSeq, count)
}

function appendJsonlEvent(
  messagesPath: string,
  parentSessionId: string,
  seq: number,
  event: SessionEventInput
): StoredSubagentEvent {
  const dir = dirname(messagesPath)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
  }
  const stored: StoredSubagentEvent = {
    ...event,
    eventId: randomUUID(),
    sessionId: parentSessionId,
    createdAt: validIsoTimestamp(event.createdAt) ?? nowIso(),
    seq
  }
  appendFileSync(messagesPath, `${JSON.stringify(stored)}\n`, 'utf-8')
  return stored
}

function synthesizeInFlightEvents(activeRun: ActiveSubagentRun): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = []
  const runId = activeRun.persistenceRun.runId

  const thinkingEntries = [...activeRun.persistenceRun.thinkingBlocks.entries()].sort(
    ([left], [right]) => left - right
  )
  for (const [contentIndex, delta] of thinkingEntries) {
    if (!delta) continue
    events.push({
      type: 'message_update',
      runId,
      message: { role: 'assistant' },
      assistantMessageEvent: {
        type: 'thinking_delta',
        contentIndex,
        delta
      }
    })
  }

  const textEntries = [...activeRun.streamingTextBlocks.entries()].sort(
    ([left], [right]) => left - right
  )
  for (const [contentIndex, delta] of textEntries) {
    if (!delta) continue
    events.push({
      type: 'message_update',
      runId,
      message: { role: 'assistant' },
      assistantMessageEvent: {
        type: 'text_delta',
        contentIndex,
        delta
      }
    })
  }

  return events
}

const MAX_FINISHED_RUNS_TRACKED = 1024

export class SubagentTranscriptStore {
  private readonly activeRuns = new Map<string, ActiveSubagentRun>()
  private readonly finishedRuns = new Set<string>()
  private readonly subscribersByRun = new Map<string, Set<SubagentTranscriptListener>>()
  private readonly toolOutputInlineLimit: number
  private readonly agentDir?: string
  private readonly persistToolOutputFn: NonNullable<
    SubagentTranscriptStoreOptions['persistToolOutput']
  >

  constructor(options: SubagentTranscriptStoreOptions = {}) {
    this.toolOutputInlineLimit = options.toolOutputInlineLimit ?? DEFAULT_TOOL_OUTPUT_INLINE_LIMIT
    this.agentDir = options.agentDir
    this.persistToolOutputFn = options.persistToolOutput ?? persistToolOutput
  }

  hasActiveRun(parentSessionId: string, childRunKey: string): boolean {
    assertSafeChildRunKey(childRunKey)
    getSessionDir(parentSessionId, this.agentDir)
    return this.activeRuns.has(mapKey(parentSessionId, childRunKey))
  }

  recordStart(
    parentSessionId: string,
    childRunKey: string,
    input: SubagentTranscriptStartInput
  ): void {
    const messagesPath = getSubagentTranscriptPath(parentSessionId, childRunKey, this.agentDir)
    const key = mapKey(parentSessionId, childRunKey)
    if (this.activeRuns.has(key)) return
    this.finishedRuns.delete(key)

    const runId = input.runId && input.runId.length > 0 ? input.runId : childRunKey
    const activeRun = this.createActiveRun(parentSessionId, childRunKey, messagesPath, runId)
    this.activeRuns.set(key, activeRun)

    const timestamp = validIsoTimestamp(input.createdAt)
    const userEvent = this.appendForActiveRun(activeRun, {
      type: 'user_message',
      runId,
      content: redactSensitiveText(input.task),
      ...(timestamp ? { createdAt: timestamp } : {})
    })
    this.broadcast(key, userEvent)

    const startedEvent = this.appendForActiveRun(activeRun, {
      type: 'run_started',
      runId,
      ...(timestamp ? { createdAt: timestamp } : {})
    })
    this.broadcast(key, startedEvent)
  }

  private trackStreamingTextBlocks(activeRun: ActiveSubagentRun, event: PhiAgentEvent): void {
    if (isPhiEventType(event, 'message_start') && event.message.role === 'assistant') {
      activeRun.streamingTextBlocks.clear()
      return
    }
    if (!isPhiEventType(event, 'message_update') || event.message.role !== 'assistant') return
    const ame = event.assistantMessageEvent
    if (ame?.type !== 'text_delta' || typeof ame.delta !== 'string' || ame.delta.length === 0) {
      return
    }
    const contentIndex = typeof ame.contentIndex === 'number' ? ame.contentIndex : 0
    const prev = activeRun.streamingTextBlocks.get(contentIndex)
    activeRun.streamingTextBlocks.set(
      contentIndex,
      prev === undefined ? ame.delta : `${prev}${ame.delta}`
    )
  }

  recordEvent(parentSessionId: string, childRunKey: string, rawEvent: PhiAgentEvent): void {
    assertSafeChildRunKey(childRunKey)
    const key = mapKey(parentSessionId, childRunKey)
    let activeRun = this.activeRuns.get(key)
    if (!activeRun) {
      if (this.finishedRuns.has(key)) return
      const messagesPath = getSubagentTranscriptPath(parentSessionId, childRunKey, this.agentDir)
      activeRun = this.createActiveRun(parentSessionId, childRunKey, messagesPath, childRunKey)
      this.activeRuns.set(key, activeRun)
    }

    const event = withEventTimestamp(rawEvent)
    this.trackStreamingTextBlocks(activeRun, event)

    const deps = this.createPersistenceDeps(activeRun)

    let forwarded: Record<string, unknown>
    try {
      forwarded = persistSessionEvent(activeRun.persistenceRun, event, deps)
    } finally {
      if (isPhiEventType(event, 'message_end') && event.message.role === 'assistant') {
        activeRun.streamingTextBlocks.clear()
      }
    }

    const subscribers = this.subscribersByRun.get(key)
    if (!subscribers || subscribers.size === 0) return

    this.broadcastToSet(subscribers, forwarded)
  }

  recordSteer(
    parentSessionId: string,
    childRunKey: string,
    text: string,
    createdAt?: string
  ): void {
    assertSafeChildRunKey(childRunKey)
    const key = mapKey(parentSessionId, childRunKey)
    const activeRun = this.activeRuns.get(key)
    const runId = activeRun?.persistenceRun.runId ?? childRunKey
    const timestamp = validIsoTimestamp(createdAt)
    const eventInput: SessionEventInput = {
      type: 'user_message',
      runId,
      content: redactSensitiveText(text),
      steered: true,
      ...(timestamp ? { createdAt: timestamp } : {})
    }

    const stored = activeRun
      ? this.appendForActiveRun(activeRun, eventInput)
      : (() => {
          const messagesPath = getSubagentTranscriptPath(
            parentSessionId,
            childRunKey,
            this.agentDir
          )
          return appendJsonlEvent(
            messagesPath,
            parentSessionId,
            countPersistedEvents(messagesPath, parentSessionId) + 1,
            eventInput
          )
        })()
    this.broadcast(key, stored)
  }

  recordFinish(
    parentSessionId: string,
    childRunKey: string,
    input: SubagentTranscriptFinishInput
  ): void {
    assertSafeChildRunKey(childRunKey)
    const key = mapKey(parentSessionId, childRunKey)
    const activeRun = this.activeRuns.get(key)
    const runId = activeRun?.persistenceRun.runId ?? childRunKey
    const timestamp = validIsoTimestamp(input.createdAt)
    const type =
      input.state === 'done'
        ? 'run_completed'
        : input.state === 'error'
          ? 'run_failed'
          : 'run_interrupted'
    const durationMs =
      typeof input.durationMs === 'number' &&
      Number.isFinite(input.durationMs) &&
      input.durationMs >= 0
        ? input.durationMs
        : undefined
    const recordedProviderError =
      input.state === 'error' ? activeRun?.persistenceRun.recordedFailureProviderError : undefined
    const eventInput: SessionEventInput = {
      type,
      runId,
      ...(timestamp ? { createdAt: timestamp } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(input.error && input.state !== 'done'
        ? { errorMessage: redactSensitiveText(input.error) }
        : {}),
      ...(recordedProviderError ? { providerError: recordedProviderError } : {})
    }

    try {
      const stored = activeRun
        ? this.appendForActiveRun(activeRun, eventInput)
        : (() => {
            const messagesPath = getSubagentTranscriptPath(
              parentSessionId,
              childRunKey,
              this.agentDir
            )
            return appendJsonlEvent(
              messagesPath,
              parentSessionId,
              countPersistedEvents(messagesPath, parentSessionId) + 1,
              eventInput
            )
          })()
      this.broadcast(key, stored)
    } finally {
      this.activeRuns.delete(key)
      this.markFinished(key)
    }
  }

  private markFinished(key: string): void {
    this.finishedRuns.delete(key)
    this.finishedRuns.add(key)
    if (this.finishedRuns.size > MAX_FINISHED_RUNS_TRACKED) {
      const oldest = this.finishedRuns.values().next().value
      if (oldest !== undefined) this.finishedRuns.delete(oldest)
    }
  }

  openTranscript(
    parentSessionId: string,
    childRunKey: string,
    listener: SubagentTranscriptListener
  ): OpenSubagentTranscriptResult {
    assertSafeChildRunKey(childRunKey)
    const key = mapKey(parentSessionId, childRunKey)
    const activeRun = this.activeRuns.get(key)
    const messagesPath =
      activeRun?.messagesPath ??
      getSubagentTranscriptPath(parentSessionId, childRunKey, this.agentDir)
    const fileExists = existsSync(messagesPath)

    const events: Record<string, unknown>[] = fileExists
      ? [...iterateSessionEventLog(messagesPath, parentSessionId)]
      : []
    const inFlightEvents = activeRun ? synthesizeInFlightEvents(activeRun) : []

    let subscribers = this.subscribersByRun.get(key)
    if (!subscribers) {
      subscribers = new Set()
      this.subscribersByRun.set(key, subscribers)
    }
    subscribers.add(listener)

    let unsubscribed = false
    const unsubscribe = (): void => {
      if (unsubscribed) return
      unsubscribed = true
      const current = this.subscribersByRun.get(key)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) {
        this.subscribersByRun.delete(key)
      }
    }

    return {
      hasTranscript: fileExists || Boolean(activeRun),
      events,
      inFlightEvents,
      activeRun: Boolean(activeRun),
      unsubscribe
    }
  }

  private createActiveRun(
    parentSessionId: string,
    childRunKey: string,
    messagesPath: string,
    runId: string
  ): ActiveSubagentRun {
    const existingCount = existsSync(messagesPath)
      ? countPersistedEvents(messagesPath, parentSessionId)
      : 0
    return {
      parentSessionId,
      childRunKey,
      messagesPath,
      nextSeq: existingCount + 1,
      persistenceRun: createPersistenceRun(parentSessionId, runId),
      streamingTextBlocks: new Map()
    }
  }

  private appendForActiveRun(
    activeRun: ActiveSubagentRun,
    event: SessionEventInput
  ): StoredSubagentEvent {
    const seq = activeRun.nextSeq
    activeRun.nextSeq += 1
    return appendJsonlEvent(activeRun.messagesPath, activeRun.parentSessionId, seq, event)
  }

  private createPersistenceDeps(activeRun: ActiveSubagentRun): SessionEventPersistenceDeps {
    const appendChildEvent = (_sessionId: string, event: SessionEventInput): StoredSubagentEvent =>
      this.appendForActiveRun(activeRun, event)

    return {
      storage: {
        appendSessionEvent: appendChildEvent,
        persistToolOutput: (sessionId, input) => this.persistToolOutputFn(sessionId, input),
        toolOutputInlineLimit: this.toolOutputInlineLimit
      },
      shared: {
        createdAtFromSummary,
        extractAssistantText: extractAssistantMessageText,
        persistSdkCompactionNotice: (_sessionId, runId, summary) => {
          if (
            summary.type !== 'notice' ||
            summary.source !== 'compaction' ||
            typeof summary.message !== 'string'
          ) {
            return null
          }
          const stored = appendChildEvent(activeRun.parentSessionId, {
            type: 'context_maintenance_notice',
            ...(runId ? { runId } : {}),
            ...createdAtFromSummary(summary),
            noticeLevel:
              summary.level === 'error'
                ? 'error'
                : summary.level === 'warning'
                  ? 'warning'
                  : 'info',
            noticeText: summary.message.slice(0, 1000)
          })
          return { source: 'phi', ...stored }
        },
        persistSdkShakeEvent: (_sessionId, runId, summary, reason) => {
          if (
            summary.type !== 'auto_compaction_end' ||
            summary.action !== 'shake' ||
            summary.skipped
          ) {
            return null
          }
          const stored = appendChildEvent(activeRun.parentSessionId, {
            type:
              summary.aborted || summary.errorMessage
                ? 'context_maintenance_notice'
                : 'context_shaken',
            ...(runId ? { runId } : {}),
            action: 'shake',
            ...createdAtFromSummary(summary),
            ...(reason ? { reason } : {}),
            ...(summary.aborted || summary.errorMessage
              ? {
                  noticeLevel: summary.aborted ? 'info' : 'warning',
                  noticeText:
                    typeof summary.errorMessage === 'string'
                      ? summary.errorMessage.slice(0, 1000)
                      : '自动精简已取消'
                }
              : {}),
            ...(typeof summary.tokensAfter === 'number' &&
            Number.isFinite(summary.tokensAfter) &&
            summary.tokensAfter >= 0
              ? { tokensAfter: summary.tokensAfter }
              : {})
          })
          return { source: 'phi', ...stored }
        },
        redactStructuredValue
      }
    }
  }

  private broadcast(key: string, event: Record<string, unknown>): void {
    const subscribers = this.subscribersByRun.get(key)
    if (!subscribers || subscribers.size === 0) return
    this.broadcastToSet(subscribers, event)
  }

  private broadcastToSet(
    subscribers: Set<SubagentTranscriptListener>,
    event: Record<string, unknown>
  ): void {
    for (const listener of [...subscribers]) {
      try {
        listener(event)
      } catch {
        // A failing subscriber must not break transcript persistence or sibling subscribers.
      }
    }
  }
}
