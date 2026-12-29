import { randomUUID } from 'node:crypto'
import { readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { EmpiricalMemoryEntry, ProjectMemoryLesson } from '../../../shared/projectMemoryTypes'
import { readEmpiricalMemory } from './empirical-memory'

/** SDK file names inside one project's memory root. */
export const MEMORY_SUMMARY_FILE = 'memory_summary.md'
export const LEARNED_LESSONS_FILE = 'learned.md'

/** Matches the SDK default `memories.summaryInjectionTokenLimit` (5000 tokens, ~4 chars each). */
export const PROMPT_BLOCK_MAX_CHARS = 20_000
const TRUNCATED_SUFFIX = '\n…（已截断）'

export interface ProjectMemoryFiles {
  summary: string
  summaryUpdatedAt: string | null
  lessons: ProjectMemoryLesson[]
  empirical: EmpiricalMemoryEntry[]
}

function isLessonLine(line: string): boolean {
  return line.trimStart().startsWith('- ')
}

function lessonText(line: string): string {
  return line.trimStart().slice(2).trim()
}

async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

export function parseLearnedLessons(raw: string): ProjectMemoryLesson[] {
  return raw
    .split('\n')
    .filter(isLessonLine)
    .map((line, index) => ({ index, text: lessonText(line) }))
}

export async function readProjectMemoryFiles(
  root: string,
  workspaceRoot?: string
): Promise<ProjectMemoryFiles> {
  const summaryPath = join(root, MEMORY_SUMMARY_FILE)
  const summary = (await readOptional(summaryPath)).trim()
  let summaryUpdatedAt: string | null = null
  if (summary) {
    try {
      summaryUpdatedAt = (await stat(summaryPath)).mtime.toISOString()
    } catch {
      summaryUpdatedAt = null
    }
  }
  const [lessonsRaw, empirical] = await Promise.all([
    readOptional(join(root, LEARNED_LESSONS_FILE)),
    readEmpiricalMemory(root, workspaceRoot)
  ])
  const lessons = parseLearnedLessons(lessonsRaw)
  return { summary, summaryUpdatedAt, lessons, empirical }
}

/**
 * Removes one lesson. `text` must still match, so a lesson the agent added after the
 * user opened the list never shifts the deletion onto a different entry.
 */
export async function deleteLearnedLesson(
  root: string,
  index: number,
  text: string
): Promise<void> {
  const path = join(root, LEARNED_LESSONS_FILE)
  const raw = await readOptional(path)
  const lines = raw.split('\n')
  let seen = -1
  const position = lines.findIndex((line) => isLessonLine(line) && ++seen === index)
  if (position < 0 || lessonText(lines[position]) !== text) {
    throw new Error('这条经验已变化，请刷新后重试')
  }
  lines.splice(position, 1)
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, lines.join('\n'), 'utf8')
  await rename(temporary, path)
}

/** Same delimiter stripping the SDK applies when it injects lessons. */
function neutralizeLesson(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/[<>`]/g, '')
    .replace(/~{2,}/g, '~')
    .replace(/\s+/g, ' ')
    .trim()
}

function truncate(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars <= TRUNCATED_SUFFIX.length) return text.slice(0, maxChars)
  return `${text.slice(0, maxChars - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`
}

function formatEmpiricalEntry(entry: EmpiricalMemoryEntry): string {
  const statement = neutralizeLesson(entry.statement)
  const paths = entry.evidencePaths.map(neutralizeLesson).join(', ')
  const stale =
    entry.stalePaths && entry.stalePaths.length > 0
      ? ` [STALE: ${entry.stalePaths.map(neutralizeLesson).join(', ')}]`
      : ''
  return `- [${entry.status}|${entry.kind}] ${statement} (evidence: ${paths})${stale}`
}

const PROMPT_BLOCK_HEADER = [
  '# Project memory',
  'Notes from earlier conversations in this project. They can be stale: verify against the current files and the user before relying on them, and prefer the user and the repository when they disagree.'
].join('\n\n')

const SUMMARY_SECTION_PREFIX = 'Memory summary:\n'
const EMPIRICAL_SECTION_PREFIX =
  'Empirical findings (project data & verified results; entries marked [STALE] had their source files modified and MUST be re-verified before citing):\n'
const PROCEDURAL_SECTION_PREFIX =
  'Procedural lessons (workflow, environment, and tool conventions):\n'

interface PromptSection {
  prefix: string
  body: string
  weight: number
}

function distributeRemainder(
  sections: PromptSection[],
  ordered: number[],
  remainingBudget: number,
  allocations: number[]
): void {
  const totalWeight = ordered.reduce((sum, index) => sum + sections[index].weight, 0)
  let distributed = 0
  for (let i = 0; i < ordered.length; i++) {
    const index = ordered[i]
    const share =
      i === ordered.length - 1
        ? remainingBudget - distributed
        : Math.floor((remainingBudget * sections[index].weight) / totalWeight)
    allocations[index] = Math.max(0, share)
    distributed += allocations[index]
  }
}

function allocateSectionBudgets(sections: PromptSection[], budget: number): number[] {
  const allocations = new Array<number>(sections.length).fill(0)
  const totalBodyLength = sections.reduce((total, section) => total + section.body.length, 0)
  if (totalBodyLength <= budget) {
    return sections.map((section) => section.body.length)
  }

  let remainingBudget = budget
  const pending = new Set(sections.map((_, index) => index))
  while (pending.size > 0 && remainingBudget > 0) {
    const pendingWeight = [...pending].reduce((sum, index) => sum + sections[index].weight, 0)
    const settled = [...pending].filter(
      (index) =>
        sections[index].body.length <=
        Math.floor((remainingBudget * sections[index].weight) / pendingWeight)
    )
    if (settled.length === 0) {
      distributeRemainder(sections, [...pending], remainingBudget, allocations)
      break
    }
    for (const index of settled) {
      allocations[index] = sections[index].body.length
      remainingBudget -= sections[index].body.length
      pending.delete(index)
    }
  }
  return allocations
}

/**
 * Prompt block for sessions whose SDK settings cwd is not the project memory root
 * (remote projects) or when injecting dual-layer memory. Plain text only: `memory://`
 * links would resolve on the wrong root.
 */
export function buildProjectMemoryPromptBlock(files: ProjectMemoryFiles): string | undefined {
  const summaryText = files.summary.trim()
  const empiricalEntries = files.empirical ?? []
  const empiricalText =
    empiricalEntries.length > 0 ? empiricalEntries.map(formatEmpiricalEntry).join('\n') : ''
  const proceduralText =
    files.lessons.length > 0
      ? files.lessons.map((lesson) => `- ${neutralizeLesson(lesson.text)}`).join('\n')
      : ''

  if (!summaryText && !empiricalText && !proceduralText) return undefined

  const sections: PromptSection[] = []
  if (summaryText) sections.push({ prefix: SUMMARY_SECTION_PREFIX, body: summaryText, weight: 45 })
  if (empiricalText) {
    sections.push({ prefix: EMPIRICAL_SECTION_PREFIX, body: empiricalText, weight: 35 })
  }
  if (proceduralText) {
    sections.push({ prefix: PROCEDURAL_SECTION_PREFIX, body: proceduralText, weight: 20 })
  }

  const overhead =
    PROMPT_BLOCK_HEADER.length +
    sections.reduce((total, section) => total + 2 + section.prefix.length, 0)
  const allocations = allocateSectionBudgets(
    sections,
    Math.max(0, PROMPT_BLOCK_MAX_CHARS - overhead)
  )

  const parts = [PROMPT_BLOCK_HEADER]
  for (let i = 0; i < sections.length; i++) {
    const body = truncate(sections[i].body, allocations[i])
    if (body) parts.push(`${sections[i].prefix}${body}`)
  }
  return parts.join('\n\n')
}
