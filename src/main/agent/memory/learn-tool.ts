import {
  EMPIRICAL_MEMORY_KINDS,
  EMPIRICAL_MEMORY_STATUSES,
  type EmpiricalMemoryEntry,
  type SaveEmpiricalMemoryInput
} from '../../../shared/projectMemoryTypes'
import type { PhiTool, PhiToolResult } from '../engine/types'
import {
  isEmpiricalMemoryKind,
  isEmpiricalMemoryStatus,
  normalizeEmpiricalEvidencePath
} from './empirical-memory'

export const PHI_LEARN_DESCRIPTION =
  "Record one durable entry in this project's memory so later sessions start with it. Use category='procedural' (default) for workflow fixes, environment conventions, or confirmed user preferences. Use category='empirical' for project data facts, verified findings, or hypothesis verdicts, and always provide at least one project-relative file path in evidencePaths. Write it self-contained (what, when, why). Capture sparingly; never record secrets, credentials, or personal data. The user can review and delete every entry in Phi's settings; memory is stored locally only."

const MAX_LESSON_CHARS = 2000
const MAX_CONTEXT_CHARS = 400

const LEARN_TOOL_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['memory'],
  properties: {
    memory: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_LESSON_CHARS,
      description:
        'The durable, self-contained lesson or empirical finding to remember (what, when, why).'
    },
    context: {
      type: 'string',
      maxLength: MAX_CONTEXT_CHARS,
      description: 'Optional short source context for procedural lessons.'
    },
    category: {
      type: 'string',
      enum: ['procedural', 'empirical'],
      description:
        "Memory layer: 'procedural' (default) for workflow/tool conventions, or 'empirical' for evidence-backed findings and dataset facts."
    },
    kind: {
      type: 'string',
      enum: [...EMPIRICAL_MEMORY_KINDS],
      description:
        "For category='empirical': 'finding' (default), 'dataset_fact', or 'hypothesis_verdict'."
    },
    status: {
      type: 'string',
      enum: [...EMPIRICAL_MEMORY_STATUSES],
      description: "For category='empirical': 'exploratory' (default), 'verified', or 'refuted'."
    },
    evidencePaths: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      description:
        "Required when category='empirical': one or more project-relative artifact/data paths supporting the statement."
    }
  }
}

export interface LearnedLessonInput {
  content: string
  context?: string
}

export type SaveLearnedLesson = (
  input: LearnedLessonInput,
  signal?: AbortSignal
) => Promise<{ stored: number }>

export type SaveEmpiricalLesson = (
  input: SaveEmpiricalMemoryInput,
  signal?: AbortSignal
) => Promise<{ entry?: EmpiricalMemoryEntry; stored: number }>

function errorResult(text: string): PhiToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

type ParsedEmpiricalToolInput =
  { ok: true; input: SaveEmpiricalMemoryInput } | { ok: false; result: PhiToolResult }

function parseEmpiricalToolInput(
  content: string,
  record: Record<string, unknown>
): ParsedEmpiricalToolInput {
  if (!Array.isArray(record.evidencePaths) || record.evidencePaths.length === 0) {
    return {
      ok: false,
      result: errorResult(
        "learn：category='empirical' 必须提供至少一个项目相对路径的 evidencePaths，未记录。"
      )
    }
  }
  const evidencePaths: string[] = []
  for (const rawPath of record.evidencePaths) {
    const normalized = normalizeEmpiricalEvidencePath(rawPath)
    if (!normalized) {
      return {
        ok: false,
        result: errorResult(
          `learn：evidencePaths 包含无效路径（必须为项目相对路径且不得包含 .. 或绝对路径）：${String(rawPath)}`
        )
      }
    }
    if (!evidencePaths.includes(normalized)) evidencePaths.push(normalized)
  }

  const kind = record.kind === undefined ? 'finding' : record.kind
  if (!isEmpiricalMemoryKind(kind)) {
    return {
      ok: false,
      result: errorResult(
        `learn：empirical kind 无效，仅支持 ${EMPIRICAL_MEMORY_KINDS.join(' / ')}。`
      )
    }
  }
  const status = record.status === undefined ? 'exploratory' : record.status
  if (!isEmpiricalMemoryStatus(status)) {
    return {
      ok: false,
      result: errorResult(
        `learn：empirical status 无效，仅支持 ${EMPIRICAL_MEMORY_STATUSES.join(' / ')}。`
      )
    }
  }
  return { ok: true, input: { kind, statement: content, evidencePaths, status } }
}

async function executeEmpiricalLearn(
  content: string,
  record: Record<string, unknown>,
  saveEmpirical: SaveEmpiricalLesson | undefined,
  signal?: AbortSignal
): Promise<PhiToolResult> {
  const parsed = parseEmpiricalToolInput(content, record)
  if (!parsed.ok) return parsed.result
  if (!saveEmpirical) {
    return errorResult('learn：当前会话不支持记录实证记忆（empirical memory），未记录。')
  }
  try {
    const result = await saveEmpirical(parsed.input, signal)
    signal?.throwIfAborted()
    if (result.stored === 0) {
      return errorResult('learn：实证记忆在去除敏感内容后为空，未记录。')
    }
    return { content: [{ type: 'text', text: '已记录到项目实证记忆。' }] }
  } catch (error) {
    signal?.throwIfAborted()
    const message = error instanceof Error ? error.message : String(error)
    return errorResult(`learn：记录实证记忆失败：${message}`)
  }
}

/**
 * Phi's own `learn`: the SDK's autolearn variant would also expose `manage_skill` and
 * write global managed skills, which Phi does not offer.
 */
export function buildProjectLearnTool(
  saveProcedural: SaveLearnedLesson,
  saveEmpirical?: SaveEmpiricalLesson
): PhiTool {
  return {
    name: 'learn',
    label: '记录经验',
    description: PHI_LEARN_DESCRIPTION,
    site: 'host',
    // Explicit discoverable overrides OMP's ESSENTIAL_BUILTIN_TOOL_NAMES default for "learn".
    loadMode: 'discoverable',
    parameters: LEARN_TOOL_PARAMETERS,
    approval: 'read',
    async execute(_toolCallId, params, _onUpdate, _ctx, signal) {
      signal?.throwIfAborted()
      const record = (params ?? {}) as Record<string, unknown>
      const content = typeof record.memory === 'string' ? record.memory.trim() : ''
      if (!content) return errorResult('learn：经验内容为空，未记录。')

      const category = record.category === undefined ? 'procedural' : record.category
      if (category !== 'procedural' && category !== 'empirical') {
        return errorResult("learn：category 无效，仅支持 'procedural' 或 'empirical'。")
      }
      if (category === 'empirical') {
        return executeEmpiricalLearn(content, record, saveEmpirical, signal)
      }

      const context = typeof record.context === 'string' ? record.context.trim() : ''
      const result = await saveProcedural({ content, ...(context ? { context } : {}) }, signal)
      signal?.throwIfAborted()
      if (result.stored === 0) {
        return errorResult('learn：经验在去除敏感内容后为空，未记录。')
      }
      return { content: [{ type: 'text', text: '已记录到项目记忆。' }] }
    }
  }
}
