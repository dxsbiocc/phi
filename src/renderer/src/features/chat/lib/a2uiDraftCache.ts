import { isRecord } from '../../../../../shared/guards'
import type { A2UISurfaceDraftState } from './a2uiModel'
import { chatCopy } from './chatCopy'

const MAX_CACHED_A2UI_DRAFTS = 32
const MAX_PREVIEW_VISITS = 64

const surfaceDraftCache = new Map<string, A2UISurfaceDraftState>()
const fallbackTextCache = new Map<string, string>()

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

export function getCachedA2UISurfaceDraft(requestId: string): A2UISurfaceDraftState | undefined {
  const existing = surfaceDraftCache.get(requestId)
  if (existing) {
    surfaceDraftCache.delete(requestId)
    surfaceDraftCache.set(requestId, existing)
  }
  return existing
}

export function setCachedA2UISurfaceDraft(draft: A2UISurfaceDraftState): void {
  setBoundedEntry(surfaceDraftCache, draft.requestId, draft)
}

export function getCachedA2UIFallbackText(requestId: string): string | undefined {
  const existing = fallbackTextCache.get(requestId)
  if (existing !== undefined) {
    fallbackTextCache.delete(requestId)
    fallbackTextCache.set(requestId, existing)
  }
  return existing
}

export function setCachedA2UIFallbackText(requestId: string, text: string): void {
  setBoundedEntry(fallbackTextCache, requestId, text)
}

export function deleteCachedA2UIDraft(requestId: string): void {
  surfaceDraftCache.delete(requestId)
  fallbackTextCache.delete(requestId)
}

export function clearCachedA2UIDrafts(): void {
  surfaceDraftCache.clear()
  fallbackTextCache.clear()
}

function sanitizePlainPreview(value: unknown, maxLen = 180): string {
  if (typeof value !== 'string') return ''
  return value
    .slice(0, Math.max(maxLen * 8, 2048))
    .replace(/\0/gu, '')
    .replace(/<[^>]*>/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLen)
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
  if (Array.isArray(rec.children)) queue.push(...rec.children.slice(0, 16))
  if (Array.isArray(rec.items)) queue.push(...rec.items.slice(0, 8))
}

export function summarizeDegradedA2UIPayload(raw: unknown): {
  title: string
  lines: string[]
} {
  if (!isRecord(raw)) return { title: chatCopy.interactiveFormNeeded, lines: [] }
  const title = sanitizePlainPreview(raw.title, 120) || chatCopy.interactiveFormNeeded
  const lines: string[] = []
  const desc = sanitizePlainPreview(raw.description, 240)
  if (desc) lines.push(desc)
  const visited = new Set<object>()
  const queue: unknown[] = isRecord(raw.root) ? [raw.root] : []
  let visits = 0
  while (queue.length > 0 && lines.length < 12 && visits < MAX_PREVIEW_VISITS) {
    const current = queue.shift()
    if (!isRecord(current) || visited.has(current)) continue
    visited.add(current)
    visits += 1
    const label = extractDegradedNodeLabel(current)
    if (label && label !== title && !lines.includes(`• ${label}`)) lines.push(`• ${label}`)
    enqueueDegradedChildren(current, queue)
  }
  return { title, lines }
}
