import { isRecord } from '../../../../../shared/guards'
import type { A2UISurfaceDraftState, A2UISurfaceFormState, A2UISurfaceViewState } from './a2uiModel'
import { chatCopy } from './chatCopy'

const MAX_CACHED_A2UI_DRAFTS = 32
const MAX_PREVIEW_VISITS = 64

export type QuestionStepperAnswerState = {
  requestId: string
  selectedByQuestion: Record<number, string>
  multiByQuestion: Record<number, string[]>
  customByQuestion: Record<number, string>
}

export type QuestionStepperViewState = {
  requestId: string
  activeQuestionIndex: number
}

const formStateCache = new Map<string, A2UISurfaceFormState>()
const viewStateCache = new Map<string, A2UISurfaceViewState>()
const fallbackTextCache = new Map<string, string>()
const questionStepperAnswerCache = new Map<string, QuestionStepperAnswerState>()
const questionStepperViewCache = new Map<string, QuestionStepperViewState>()

function getBoundedEntry<V>(cache: Map<string, V>, key: string): V | undefined {
  const existing = cache.get(key)
  if (existing !== undefined) {
    cache.delete(key)
    cache.set(key, existing)
  }
  return existing
}

function setBoundedEntry<V>(cache: Map<string, V>, key: string, value: V): void {
  if (!key) return
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  while (cache.size > MAX_CACHED_A2UI_DRAFTS) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    cache.delete(oldestKey)
  }
}

export function getCachedA2UIFormState(requestId: string): A2UISurfaceFormState | undefined {
  return getBoundedEntry(formStateCache, requestId)
}

export function setCachedA2UIFormState(formState: A2UISurfaceFormState): void {
  setBoundedEntry(formStateCache, formState.requestId, formState)
}

export function getCachedA2UIViewState(requestId: string): A2UISurfaceViewState | undefined {
  return getBoundedEntry(viewStateCache, requestId)
}

export function setCachedA2UIViewState(viewState: A2UISurfaceViewState): void {
  setBoundedEntry(viewStateCache, viewState.requestId, viewState)
}

export function getCachedA2UISurfaceDraft(requestId: string): A2UISurfaceDraftState | undefined {
  const form = getCachedA2UIFormState(requestId)
  if (!form) return undefined
  const view = getCachedA2UIViewState(requestId)
  return {
    requestId,
    dataModel: form.dataModel,
    errorsByPath: form.errorsByPath,
    hasSubmittedAttempt: form.hasSubmittedAttempt,
    activeTabsByKey: view?.activeTabsByKey ?? {},
    expandedSectionsByKey: view?.expandedSectionsByKey ?? {},
    tableSortByKey: view?.tableSortByKey ?? {}
  }
}

export function setCachedA2UISurfaceDraft(draft: A2UISurfaceDraftState): void {
  setCachedA2UIFormState({
    requestId: draft.requestId,
    dataModel: draft.dataModel,
    errorsByPath: draft.errorsByPath,
    hasSubmittedAttempt: draft.hasSubmittedAttempt
  })
  setCachedA2UIViewState({
    requestId: draft.requestId,
    activeTabsByKey: draft.activeTabsByKey,
    expandedSectionsByKey: draft.expandedSectionsByKey,
    tableSortByKey: draft.tableSortByKey ?? {}
  })
}

export function getCachedA2UIFallbackText(requestId: string): string | undefined {
  return getBoundedEntry(fallbackTextCache, requestId)
}

export function setCachedA2UIFallbackText(requestId: string, text: string): void {
  setBoundedEntry(fallbackTextCache, requestId, text)
}

export function getCachedQuestionStepperAnswerState(
  requestId: string
): QuestionStepperAnswerState | undefined {
  return getBoundedEntry(questionStepperAnswerCache, requestId)
}

export function setCachedQuestionStepperAnswerState(state: QuestionStepperAnswerState): void {
  setBoundedEntry(questionStepperAnswerCache, state.requestId, state)
}

export function getCachedQuestionStepperViewState(
  requestId: string
): QuestionStepperViewState | undefined {
  return getBoundedEntry(questionStepperViewCache, requestId)
}

export function setCachedQuestionStepperViewState(state: QuestionStepperViewState): void {
  setBoundedEntry(questionStepperViewCache, state.requestId, state)
}

export function deleteCachedA2UIDraft(requestId: string): void {
  formStateCache.delete(requestId)
  viewStateCache.delete(requestId)
  fallbackTextCache.delete(requestId)
  questionStepperAnswerCache.delete(requestId)
  questionStepperViewCache.delete(requestId)
}

export function clearCachedA2UIDrafts(): void {
  formStateCache.clear()
  viewStateCache.clear()
  fallbackTextCache.clear()
  questionStepperAnswerCache.clear()
  questionStepperViewCache.clear()
}

function sanitizePlainPreview(value: unknown, maxLen = 180): string {
  if (typeof value !== 'string' || value.length === 0) return ''
  let s =
    value.length > Math.max(maxLen * 8, 2048) ? value.slice(0, Math.max(maxLen * 8, 2048)) : value
  if (s.includes('\0')) s = s.replace(/\0/gu, '')
  if (s.includes('<')) s = s.replace(/<[^>]*>/gu, '')
  s = s.replace(/\s+/gu, ' ').trim()
  return s.length > maxLen ? s.slice(0, maxLen) : s
}

function summarizeTableColumnsPreview(rec: Record<string, unknown>): string {
  if (!Array.isArray(rec.columns)) return ''
  const colLabels = rec.columns
    .slice(0, 6)
    .map((col) => (isRecord(col) ? sanitizePlainPreview(col.label ?? col.key, 32) : ''))
    .filter((item) => item.length > 0)
  if (colLabels.length === 0) return sanitizePlainPreview(rec.bindPath, 80)
  const prefix = sanitizePlainPreview(rec.bindPath, 48)
  return prefix ? `${prefix} (${colLabels.join(', ')})` : colLabels.join(', ')
}

function extractDegradedNodeLabel(rec: Record<string, unknown>): string {
  if (rec.type === 'Button') return ''
  return (
    sanitizePlainPreview(rec.label, 100) ||
    sanitizePlainPreview(rec.title, 100) ||
    sanitizePlainPreview(rec.text, 140) ||
    summarizeTableColumnsPreview(rec)
  )
}

function enqueueDegradedChildren(rec: Record<string, unknown>, queue: unknown[]): void {
  if (Array.isArray(rec.children)) {
    const cap = Math.min(rec.children.length, 16)
    for (let idx = 0; idx < cap; idx += 1) queue.push(rec.children[idx])
  }
  if (Array.isArray(rec.items)) {
    const cap = Math.min(rec.items.length, 8)
    for (let idx = 0; idx < cap; idx += 1) queue.push(rec.items[idx])
  }
}

export function summarizeDegradedA2UIPayload(raw: unknown): {
  title: string
  lines: string[]
} {
  if (!isRecord(raw)) return { title: chatCopy.interactiveFormNeeded, lines: [] }
  const title = sanitizePlainPreview(raw.title, 120) || chatCopy.interactiveFormNeeded
  const lines: string[] = []
  const seenLines = new Set<string>()
  const desc = sanitizePlainPreview(raw.description, 240)
  if (desc) {
    lines.push(desc)
    seenLines.add(desc)
  }
  const visited = new Set<object>()
  const queue: unknown[] = isRecord(raw.root) ? [raw.root] : []
  let visits = 0
  for (
    let head = 0;
    head < queue.length && lines.length < 12 && visits < MAX_PREVIEW_VISITS;
    head += 1
  ) {
    const current = queue[head]
    if (!isRecord(current) || visited.has(current)) continue
    visited.add(current)
    visits += 1
    const label = extractDegradedNodeLabel(current)
    const bullet = label && label !== title ? `• ${label}` : ''
    if (bullet && !seenLines.has(bullet)) {
      seenLines.add(bullet)
      lines.push(bullet)
    }
    enqueueDegradedChildren(current, queue)
  }
  return { title, lines }
}
