import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { clearTimeout, setTimeout } from 'node:timers'

import { LEARNED_LESSONS_FILE, parseLearnedLessons } from './project-memory-files'
import { isRecord } from '../../../shared/guards'
import { normalizeProjectMemorySettings } from '../../../shared/projectMemoryTypes'

export const DEFAULT_STEP_LESSONS_MAX_BYTES = 1024
export const DEFAULT_STEP_LESSONS_MAX_ITEMS = 8
export const MAX_STEP_LESSON_CHARS = 280
const OPTIONAL_MEMORY_READ_TIMEOUT_MS = 2_000

export interface StepLessonsBudgetOptions {
  maxBytes?: number
  maxItems?: number
}

export interface ReadStepProceduralLessonsOptions extends StepLessonsBudgetOptions {
  memoryRoot?: string
}

function truncateUtf16Safe(input: string, maxChars: number): string {
  if (input.length <= maxChars) {
    return input
  }

  let end = maxChars
  const boundaryCode = input.charCodeAt(end - 1)
  if (boundaryCode >= 0xd800 && boundaryCode <= 0xdbff) {
    end -= 1
  }

  return input.slice(0, end).trimEnd()
}

/**
 * Sanitizes a single procedural lesson before injecting it into `step-prompt`.
 * Strips Unicode control/format characters (`[\p{Cc}\p{Cf}]`), backticks, and
 * angle brackets, collapses whitespace, and caps length to 280 characters so a
 * malformed or adversarial memory line cannot break prompt/Markdown structure.
 */
export function sanitizeStepLessonText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) {
    return ''
  }

  const normalized = text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/[<>`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()

  if (!normalized) {
    return ''
  }

  return truncateUtf16Safe(normalized, MAX_STEP_LESSON_CHARS)
}

function resolveBudgetOptions(
  optionsOrMaxBytes?: StepLessonsBudgetOptions | number,
  maybeMaxItems?: number
): { maxBytes: number; maxItems: number } {
  if (typeof optionsOrMaxBytes === 'number') {
    return {
      maxBytes: optionsOrMaxBytes,
      maxItems: maybeMaxItems ?? DEFAULT_STEP_LESSONS_MAX_ITEMS
    }
  }

  return {
    maxBytes: optionsOrMaxBytes?.maxBytes ?? DEFAULT_STEP_LESSONS_MAX_BYTES,
    maxItems: optionsOrMaxBytes?.maxItems ?? DEFAULT_STEP_LESSONS_MAX_ITEMS
  }
}

/**
 * Selects deduplicated, non-empty procedural lessons in file order (`learned.md` stores newest first).
 * Guarantees via `Buffer.byteLength(..., 'utf8')` that formatting the returned items
 * as `- <item>` joined with `\n` never exceeds `maxBytes` (default 1024) or `maxItems` (default 8).
 */
export function selectBoundedProceduralLessons(
  lessons: readonly { text: string }[],
  options?: StepLessonsBudgetOptions
): string[]
export function selectBoundedProceduralLessons(
  lessons: readonly { text: string }[],
  maxBytes?: number,
  maxItems?: number
): string[]
export function selectBoundedProceduralLessons(
  lessons: readonly { text: string }[],
  optionsOrMaxBytes?: StepLessonsBudgetOptions | number,
  maybeMaxItems?: number
): string[] {
  if (!Array.isArray(lessons) || lessons.length === 0) {
    return []
  }

  const { maxBytes, maxItems } = resolveBudgetOptions(optionsOrMaxBytes, maybeMaxItems)
  if (maxBytes <= 0 || maxItems <= 0 || Number.isNaN(maxBytes) || Number.isNaN(maxItems)) {
    return []
  }

  const selected: string[] = []
  const seenNormalized = new Set<string>()
  let formattedBytes = 0

  for (let index = 0; index < lessons.length; index += 1) {
    if (selected.length >= maxItems) {
      break
    }

    const candidate = lessons[index]
    if (!candidate || typeof candidate.text !== 'string') {
      continue
    }

    const sanitized = sanitizeStepLessonText(candidate.text)
    if (!sanitized) {
      continue
    }

    const dedupeKey = sanitized.toLowerCase()
    if (seenNormalized.has(dedupeKey)) {
      continue
    }

    const prefixBytes = selected.length === 0 ? 2 : 3
    const candidateLineBytes = prefixBytes + Buffer.byteLength(sanitized, 'utf8')
    if (formattedBytes + candidateLineBytes > maxBytes) {
      seenNormalized.add(dedupeKey)
      continue
    }

    seenNormalized.add(dedupeKey)
    selected.push(sanitized)
    formattedBytes += candidateLineBytes
  }

  return selected
}

/**
 * Reads `learned.md` under `memoryRoot` and extracts prompt-safe, byte-bounded
 * procedural lessons for `PlanStep` subagent prompt injection.
 * Silently returns `[]` when `memoryRoot` is missing, `ENOENT`, or unreadable.
 */
export async function readStepProceduralLessons(
  options: ReadStepProceduralLessonsOptions = {}
): Promise<string[]> {
  const memoryRoot = options.memoryRoot?.trim()
  if (!memoryRoot) {
    return []
  }

  try {
    const raw = await readFile(join(memoryRoot, LEARNED_LESSONS_FILE), 'utf8')
    if (!raw.trim()) {
      return []
    }

    const parsed = parseLearnedLessons(raw)
    const budgetOptions: StepLessonsBudgetOptions = {}
    if (options.maxBytes !== undefined) {
      budgetOptions.maxBytes = options.maxBytes
    }
    if (options.maxItems !== undefined) {
      budgetOptions.maxItems = options.maxItems
    }

    return selectBoundedProceduralLessons(parsed, budgetOptions)
  } catch {
    return []
  }
}

/**
 * Read the desktop-owned memory snapshot only for a session that has Project
 * Memory enabled. This works for local and SSH sessions without assuming that
 * the kernel's filesystem contains the desktop's project memory directory.
 * Missing policy, a failed request, or a disabled policy after the read all
 * fail closed to an empty set of historical context.
 */
export async function readEnabledStepProceduralLessons(options: {
  memoryPolicy: () => unknown
  readSnapshot: () => Promise<unknown>
  timeoutMs?: number
}): Promise<string[]> {
  let cancelTimer: (() => void) | undefined
  try {
    if (!normalizeProjectMemorySettings(options.memoryPolicy()).enabled) return []
    // Optional historical context must not indefinitely delay dispatch when a
    // desktop service is disconnected or slow. The host owns its own timeout;
    // late responses are ignored and never inserted into this launched step.
    const response = await Promise.race([
      options.readSnapshot(),
      new Promise<undefined>((resolve) => {
        const timer = setTimeout(
          () => resolve(undefined),
          options.timeoutMs ?? OPTIONAL_MEMORY_READ_TIMEOUT_MS
        )
        cancelTimer = () => clearTimeout(timer)
      })
    ])
    if (!normalizeProjectMemorySettings(options.memoryPolicy()).enabled) return []
    if (!isRecord(response) || !isRecord(response.snapshot)) return []
    if (!Array.isArray(response.snapshot.lessons)) return []
    return selectBoundedProceduralLessons(
      response.snapshot.lessons.filter(
        (lesson): lesson is { text: string } => isRecord(lesson) && typeof lesson.text === 'string'
      )
    )
  } catch {
    return []
  } finally {
    cancelTimer?.()
  }
}
