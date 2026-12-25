import { parseA2UIInteractionResultStrict } from '../../shared/a2uiTypes'
import { IPC } from '../../shared/ipcChannels'
import { randomUUID } from 'node:crypto'
import type { BrowserWindow } from 'electron'

import type {
  AgentUserInteractionAnswer,
  AgentUserInteractionQuestion,
  AgentUserInteractionRequest,
  AgentUserInteractionResponse,
  McpAuthChoice,
  MissingToolChoice
} from '../../shared/agentInteractionTypes'

type InteractionWindow = BrowserWindow

type PendingInteraction = {
  request: AgentUserInteractionRequest
  settle: (response: AgentUserInteractionResponse) => void
  /** Only the window showing the request may answer it; null while no window shows it. */
  senderId: number | null
  responder: InteractionWindow['webContents'] | null
  detachWindow: () => void
}

export type AgentUserInteractionInput = {
  requestId?: string
  questions: AgentUserInteractionQuestion[]
  a2ui?: AgentUserInteractionRequest['a2ui']
  planReview?: AgentUserInteractionRequest['planReview']
  missingTool?: AgentUserInteractionRequest['missingTool']
  mcpAuth?: AgentUserInteractionRequest['mcpAuth']
  sessionId?: string
  sessionPath?: string
  sessionGeneration?: number
  runId?: string
  cwd?: string
  projectName?: string
}

const pendingInteractions = new Map<string, PendingInteraction>()
const VALID_ANSWER_KINDS = new Set(['option', 'custom', 'multi'])

function isUsableWindow(window: InteractionWindow | null): window is InteractionWindow {
  return Boolean(window && !window.isDestroyed() && !window.webContents.isDestroyed?.())
}

function notifyInteractionAutoDismissed(
  responder: InteractionWindow['webContents'] | null,
  requestId: string
): void {
  if (!responder || responder.isDestroyed?.()) return
  try {
    responder.send(IPC.agent.interactionCancelled, requestId)
  } catch {
    // Ignore destroyed/closed webContents races during abort teardown.
  }
}

function addWindowUnavailableListener(window: InteractionWindow, callback: () => void): () => void {
  const webContents = window.webContents
  const onUnavailable = (): void => callback()
  const onNavigation = (...args: unknown[]): void => {
    const isInPlace = args[2]
    const isMainFrame = args[3]
    if (isInPlace === true || isMainFrame === false) return
    callback()
  }

  window.once('closed', onUnavailable)
  webContents.once('destroyed', onUnavailable)
  webContents.once('render-process-gone', onUnavailable)
  webContents.on('did-start-navigation', onNavigation)

  return () => {
    window.removeListener('closed', onUnavailable)
    webContents.removeListener('destroyed', onUnavailable)
    webContents.removeListener('render-process-gone', onUnavailable)
    webContents.removeListener('did-start-navigation', onNavigation)
  }
}

const MAX_IPC_ANSWERS = 64
const MAX_IPC_SELECTED_ITEMS = 100
const MAX_IPC_QUESTION_LENGTH = 2000
const MAX_IPC_ANSWER_LENGTH = 8000
const MAX_IPC_NOTE_LENGTH = 4000
const MAX_IPC_ERROR_LENGTH = 2000
const MAX_IPC_TOOL_PATH_LENGTH = 4096

function sanitizeBoundedIpcString(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== 'string') return undefined
  return raw.replace(/\0/gu, '').slice(0, maxLength)
}

function sanitizeSingleLinePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (/[\0\r\n]/u.test(raw)) return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_IPC_TOOL_PATH_LENGTH) return undefined
  return trimmed
}

function sanitizeMissingToolChoice(raw: unknown): MissingToolChoice | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (rec.action === 'cancel') return { action: 'cancel' }
  if (rec.action === 'candidate' || rec.action === 'path') {
    const path = sanitizeSingleLinePath(rec.path)
    return path ? { action: rec.action, path } : undefined
  }
  if (rec.action === 'install') {
    if (rec.location === undefined || rec.location === '') return { action: 'install' }
    const location = sanitizeSingleLinePath(rec.location)
    return location ? { action: 'install', location } : { action: 'install' }
  }
  return undefined
}

function sanitizeMcpAuthChoice(raw: unknown): McpAuthChoice | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (rec.action === 'authenticated' || rec.action === 'cancel') {
    return { action: rec.action }
  }
  return undefined
}

function isValidAnswerHeader(rec: Record<string, unknown>): boolean {
  const question = sanitizeBoundedIpcString(rec.question, MAX_IPC_QUESTION_LENGTH)
  return (
    typeof rec.questionIndex === 'number' &&
    Number.isInteger(rec.questionIndex) &&
    rec.questionIndex >= 0 &&
    question !== undefined &&
    question.length > 0 &&
    typeof rec.kind === 'string' &&
    VALID_ANSWER_KINDS.has(rec.kind)
  )
}

function sanitizeInteractionAnswer(raw: unknown): AgentUserInteractionAnswer | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (!isValidAnswerHeader(rec)) return null
  const question = sanitizeBoundedIpcString(rec.question, MAX_IPC_QUESTION_LENGTH)!
  const answer = sanitizeBoundedIpcString(rec.answer, MAX_IPC_ANSWER_LENGTH) ?? null
  const selected = Array.isArray(rec.selected)
    ? rec.selected
        .slice(0, MAX_IPC_SELECTED_ITEMS)
        .map((item) => sanitizeBoundedIpcString(item, MAX_IPC_QUESTION_LENGTH))
        .filter((item): item is string => item !== undefined)
    : undefined
  const notes = sanitizeBoundedIpcString(rec.notes, MAX_IPC_NOTE_LENGTH)
  const preview = sanitizeBoundedIpcString(rec.preview, MAX_IPC_ANSWER_LENGTH)
  return {
    questionIndex: rec.questionIndex as number,
    question,
    kind: rec.kind as AgentUserInteractionAnswer['kind'],
    answer,
    ...(selected !== undefined ? { selected } : {}),
    ...(notes !== undefined ? { notes } : {}),
    ...(preview !== undefined ? { preview } : {})
  }
}

function sanitizeInteractionResponse(
  requestId: string,
  response: unknown,
  cancelledArg: boolean
): AgentUserInteractionResponse {
  const safeObj =
    typeof response === 'object' && response !== null && !Array.isArray(response)
      ? (response as Record<string, unknown>)
      : {}
  const cancelled = Boolean(cancelledArg || safeObj.cancelled === true)
  const answers =
    !cancelled && Array.isArray(safeObj.answers)
      ? safeObj.answers
          .slice(0, MAX_IPC_ANSWERS)
          .map(sanitizeInteractionAnswer)
          .filter((item): item is AgentUserInteractionAnswer => item !== null)
      : []
  const parsedA2ui =
    !cancelled && safeObj.a2uiResult !== undefined
      ? parseA2UIInteractionResultStrict(safeObj.a2uiResult)
      : undefined
  const missingToolChoice = !cancelled
    ? sanitizeMissingToolChoice(safeObj.missingToolChoice)
    : undefined
  const mcpAuthChoice = !cancelled ? sanitizeMcpAuthChoice(safeObj.mcpAuthChoice) : undefined
  const globalNote = sanitizeBoundedIpcString(safeObj.globalNote, MAX_IPC_NOTE_LENGTH)
  const error = sanitizeBoundedIpcString(safeObj.error, MAX_IPC_ERROR_LENGTH)
  return {
    requestId,
    answers,
    ...(parsedA2ui?.ok ? { a2uiResult: parsedA2ui.data } : {}),
    ...(missingToolChoice ? { missingToolChoice } : {}),
    ...(mcpAuthChoice ? { mcpAuthChoice } : {}),
    cancelled,
    ...(globalNote !== undefined ? { globalNote } : {}),
    ...(error !== undefined ? { error } : {})
  }
}

export function resolveAgentUserInteraction(
  requestId: string,
  response: AgentUserInteractionResponse,
  cancelled = false,
  senderId?: number
): void {
  if (typeof requestId !== 'string' || requestId.length === 0) return
  const pending = pendingInteractions.get(requestId)
  if (!pending || (senderId !== undefined && pending.senderId !== senderId)) return
  pending.settle(sanitizeInteractionResponse(requestId, response, cancelled))
}

export function hasPendingAgentUserInteractions(sessionId: string): boolean {
  for (const pending of pendingInteractions.values()) {
    if (pending.request.sessionId === sessionId) return true
  }
  return false
}

export function cancelAgentUserInteractions(scope?: {
  sessionId?: string
  runId?: string
}): AgentUserInteractionRequest[] {
  const cancelled: AgentUserInteractionRequest[] = []
  for (const [requestId, pending] of [...pendingInteractions.entries()]) {
    if (scope?.sessionId && pending.request.sessionId !== scope.sessionId) continue
    if (scope?.runId && pending.request.runId !== scope.runId) continue
    cancelled.push(pending.request)
    pending.settle({ requestId, answers: [], cancelled: true })
  }
  return cancelled
}

/**
 * Shows a pending question in `window`. Losing that window does not cancel it: the run keeps
 * waiting, and the next window to load receives it again.
 */
function showInteraction(pending: PendingInteraction, window: InteractionWindow): void {
  pending.detachWindow()
  const webContents = window.webContents
  const senderId = webContents.id
  pending.senderId = senderId
  pending.responder = webContents
  const release = (): void => {
    pending.detachWindow()
    if (pending.senderId === senderId) {
      pending.senderId = null
      pending.responder = null
    }
  }
  pending.detachWindow = addWindowUnavailableListener(window, release)
  try {
    webContents.send(IPC.agent.interactionRequested, pending.request)
  } catch {
    release()
  }
}

/** A newly loaded window takes over every question still waiting for an answer. */
export function showPendingAgentUserInteractions(window: InteractionWindow): void {
  if (!isUsableWindow(window)) return
  for (const pending of pendingInteractions.values()) showInteraction(pending, window)
}

function buildOptionalRequestPayloads(
  input: AgentUserInteractionInput
): Partial<AgentUserInteractionRequest> {
  return {
    ...(input.a2ui ? { a2ui: input.a2ui } : {}),
    ...(input.planReview ? { planReview: input.planReview } : {}),
    ...(input.missingTool ? { missingTool: input.missingTool } : {}),
    ...(input.mcpAuth ? { mcpAuth: input.mcpAuth } : {})
  }
}

function buildOptionalRequestMetadata(
  input: AgentUserInteractionInput
): Partial<AgentUserInteractionRequest> {
  return {
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.sessionPath ? { sessionPath: input.sessionPath } : {}),
    ...(typeof input.sessionGeneration === 'number'
      ? { sessionGeneration: input.sessionGeneration }
      : {}),
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.projectName ? { projectName: input.projectName } : {})
  }
}

function buildPendingInteractionRequest(
  input: AgentUserInteractionInput
): AgentUserInteractionRequest {
  return {
    requestId: input.requestId ?? randomUUID(),
    questions: input.questions,
    ...buildOptionalRequestPayloads(input),
    ...buildOptionalRequestMetadata(input)
  }
}

export function waitForAgentUserInteraction(
  input: AgentUserInteractionInput,
  window: InteractionWindow | null,
  signals: ReadonlyArray<AbortSignal | undefined> = []
): Promise<AgentUserInteractionResponse> {
  return new Promise<AgentUserInteractionResponse>((resolve) => {
    const request = buildPendingInteractionRequest(input)
    let settled = false
    const cleanupFns: Array<() => void> = []

    const settle = (response: AgentUserInteractionResponse): void => {
      if (settled) return
      settled = true
      pendingInteractions.delete(request.requestId)
      for (const cleanup of cleanupFns.splice(0)) {
        cleanup()
      }
      resolve(response)
    }

    const pending: PendingInteraction = {
      request,
      settle,
      senderId: null,
      responder: null,
      detachWindow: () => undefined
    }
    pendingInteractions.set(request.requestId, pending)
    cleanupFns.push(() => pending.detachWindow())

    for (const signal of signals) {
      if (!signal) continue
      if (signal.aborted) {
        settle({ requestId: request.requestId, answers: [], cancelled: true })
        return
      }
      const onAbort = (): void => {
        const activeResponder = pending.responder
        settle({ requestId: request.requestId, answers: [], cancelled: true })
        notifyInteractionAutoDismissed(activeResponder, request.requestId)
      }
      signal.addEventListener('abort', onAbort, { once: true })
      cleanupFns.push(() => signal.removeEventListener('abort', onAbort))
    }

    if (isUsableWindow(window)) showInteraction(pending, window)
  })
}
